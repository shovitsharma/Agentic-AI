// CA workflow engine. A scheduled scan enqueues one run per workflow slot; the
// worker executes the trigger and actions and CaWorkflowRun records every attempt.
import CaClient from '../models/CaClient.js';
import CaSettings from '../models/CaSettings.js';
import CaTask from '../models/CaTask.js';
import User from '../models/User.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import CaWorkflow from '../models/CaWorkflow.js';
import CaWorkflowDelivery from '../models/CaWorkflowDelivery.js';
import CaWorkflowRun from '../models/CaWorkflowRun.js';
import { caWorkflowQueue } from '../config/queue.js';
import { sendWorkflowEmail } from '../config/sendEmail.js';
import { deliverCaEmailFallback } from './caEmailFallback.js';
import { buildLog, humanDocList, missingDocs } from './caCore.js';
import { whatsappGate } from './caConsent.js';
import { notifyCa } from './caNotify.js';
import { sendOutboundTemplateMessage } from './whatsappOutbound.js';
import {
  DEFAULT_EVERY_MINUTES,
  WORKFLOW_ACTION_ALIASES,
  matchesWorkflowConditions,
  workflowJobId,
  workflowMessage,
  workflowNextRunAt,
  workflowSlot,
  workflowTaskTitle,
} from './caWorkflows.js';

const MAX_CLIENTS = Number(process.env.CA_WORKFLOW_BATCH || 200);
const TASK_DUE_HOURS = 24;

const ensureConversation = async (workspaceId, phone, name) => {
  const contact = await WhatsAppContact.findOneAndUpdate(
    { workspaceId, phone },
    { $setOnInsert: { workspaceId, phone, source: 'ca' }, ...(name ? { $set: { name } } : {}) },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId, contactId: contact._id },
    { $setOnInsert: { workspaceId, contactId: contact._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return { contact, conversation };
};

const sinceFor = (workflow) => workflow.schedule?.lastRunAt || workflow.createdAt || new Date(0);

const loadTriggerClients = async (workflow, now) => {
  const base = { owner: workflow.owner, archivedAt: null };
  const limit = MAX_CLIENTS;

  switch (workflow.trigger) {
    case 'document.missing':
      return { clients: await CaClient.find(base).sort({ updatedAt: -1 }).limit(limit).lean() };
    case 'client.created':
      return { clients: await CaClient.find({ ...base, createdAt: { $gte: sinceFor(workflow) } }).sort({ createdAt: -1 }).limit(limit).lean() };
    case 'document.uploaded':
      return { clients: await CaClient.find({ ...base, 'receivedDocs.receivedAt': { $gte: sinceFor(workflow) } }).sort({ updatedAt: -1 }).limit(limit).lean() };
    case 'task.due': {
      const horizon = new Date(now.getTime() + TASK_DUE_HOURS * 60 * 60 * 1000);
      const tasks = await CaTask.find({
        owner: workflow.owner,
        archivedAt: null,
        status: { $ne: 'done' },
        dueAt: { $ne: null, $gte: now, $lte: horizon },
      }).select('client').lean();
      const ids = [...new Set(tasks.map((task) => String(task.client || '')).filter(Boolean))];
      if (!ids.length) return { clients: [] };
      return { clients: await CaClient.find({ ...base, _id: { $in: ids } }).limit(limit).lean() };
    }
    case 'invoice.due':
      return { clients: [], skipped: 'invoices-not-available' };
    case 'deadline.approaching':
      return { clients: [], skipped: 'deadlines-not-available' };
    default:
      throw new Error(`Unknown workflow trigger: ${workflow.trigger}`);
  }
};

const resolveStaffEmail = async (workflow, client, recipient, cache) => {
  const userId = recipient === 'assignee' ? (client.assignedEmployeeId || workflow.owner) : workflow.owner;
  const key = String(userId);
  if (cache.has(key)) return cache.get(key);
  const user = await User.findById(userId).select('email').lean();
  const email = user?.email || '';
  cache.set(key, email);
  return email;
};

const emailRecipient = async (workflow, client, action, cache) => {
  if (action.recipient === 'client') return client.email || '';
  return resolveStaffEmail(workflow, client, action.recipient, cache);
};

const managerRecipients = async (workflow) => {
  const users = await User.find({
    $or: [{ _id: workflow.owner }, { workspaceId: workflow.owner }],
    deletedAt: null,
  }).select('_id caRole').lean();
  return users
    .filter((user) => String(user._id) === String(workflow.owner) || ['admin', 'manager'].includes(user.caRole))
    .map((user) => user._id);
};

const deliveryExists = async (key) => Boolean(await CaWorkflowDelivery.exists(key));

const recordDelivery = async (key) => {
  try {
    await CaWorkflowDelivery.create(key);
    return true;
  } catch (error) {
    if (error?.code === 11000) return false;
    throw error;
  }
};

const sendEmailFallback = async ({ workflow, client, action, baseKey, result }) => {
  const key = { ...baseKey, channel: 'email' };
  return deliverCaEmailFallback({
    workflow,
    client,
    action,
    key,
    result,
    hasDelivery: deliveryExists,
    recordDelivery,
    sendEmail: sendWorkflowEmail,
    logDelivery: (message) => CaClient.updateOne(
      { _id: client._id, owner: workflow.owner },
      { $push: { logs: buildLog('system', 'message', message) } },
    ),
  });
};

const runAction = async ({ workflow, client, action, index, slot, missing, settings, cache, result }) => {
  // Legacy documents were saved with type `notify` (still allowed by the
  // schema enum); normalize here so old workflows execute instead of dying
  // at the Unknown workflow action throw at the end of this function.
  if (WORKFLOW_ACTION_ALIASES[action?.type]) action = { ...action, type: WORKFLOW_ACTION_ALIASES[action.type] };
  const baseKey = {
    owner: workflow.owner,
    workflow: workflow._id,
    client: client._id,
    slot,
    actionIndex: index,
  };

  if (action.type === 'notify_staff') {
    const recipient = action.recipient === 'assignee' ? (client.assignedEmployeeId || workflow.owner) : workflow.owner;
    const delivery = await notifyCa({
      owner: workflow.owner,
      recipient,
      client: client._id,
      type: 'workflow',
      message: workflowMessage(action, client),
      link: `/dashboard/ca/clients/${client._id}`,
      dedupeKey: `ca-workflow:${workflow._id}:${client._id}:${slot}:${index}`,
    });
    if (delivery?.created) result.notified += 1;
    else if (delivery?.skipped === 'duplicate') result.duplicates += 1;
    else if (delivery?.skipped === 'error') throw new Error('Workflow notification could not be saved');
    else result.skipped += 1;
    return false;
  }

  if (action.type === 'create_task') {
    const title = workflowTaskTitle(action, client);
    const existing = await CaTask.findOne({
      owner: workflow.owner,
      client: client._id,
      workflow: workflow._id,
      title,
      status: { $ne: 'done' },
      archivedAt: null,
    }).select('_id').lean();
    if (existing) {
      result.duplicates += 1;
      return false;
    }
    await CaTask.create({
      owner: workflow.owner,
      client: client._id,
      title,
      notes: workflowMessage(action, client),
      assignee: action.recipient === 'assignee' ? (client.assignedEmployeeId || workflow.owner) : workflow.owner,
      priority: 'medium',
      dueAt: new Date(Date.now() + action.dueInHours * 60 * 60 * 1000),
      status: 'open',
      workflow: workflow._id,
      workflowAction: index,
      createdBy: workflow.createdBy || null,
    });
    result.tasksCreated += 1;
    return false;
  }

  if (action.type === 'escalate') {
    const recipients = await managerRecipients(workflow);
    if (!recipients.length) {
      result.skipped += 1;
      return false;
    }
    for (const recipient of recipients) {
      const delivery = await notifyCa({
        owner: workflow.owner,
        recipient,
        client: client._id,
        type: 'workflow',
        message: workflowMessage(action, client),
        link: `/dashboard/ca/clients/${client._id}`,
        dedupeKey: `ca-workflow:${workflow._id}:${client._id}:${slot}:${index}:${recipient}`,
      });
      if (delivery?.created) {
        result.escalated += 1;
        result.notified += 1;
      } else if (delivery?.skipped === 'duplicate') result.duplicates += 1;
      else result.skipped += 1;
    }
    return false;
  }

  if (action.type === 'stop_workflow') {
    result.stopped += 1;
    return true;
  }

  if (action.type === 'send_email') {
    const to = await emailRecipient(workflow, client, action, cache);
    if (!to) {
      result.skipped += 1;
      return false;
    }
    const key = { ...baseKey, channel: 'email' };
    if (await deliveryExists(key)) {
      result.duplicates += 1;
      return false;
    }
    const delivery = await sendWorkflowEmail({
      to,
      subject: action.title || `Follow-up for ${client.name}`,
      text: workflowMessage(action, client),
    });
    if (delivery?.sent) {
      await recordDelivery(key);
      result.emailsSent += 1;
    } else {
      result.skipped += 1;
    }
    return false;
  }

  if (action.type === 'send_whatsapp') {
    if (!client.phone) {
      if (!(await sendEmailFallback({ workflow, client, action, baseKey, result }))) result.skipped += 1;
      return false;
    }
    const templateName = settings?.templates?.docReminder?.name || '';
    const templateLanguage = settings?.templates?.docReminder?.language || 'en';
    // Consent and an approved template are both required before a message can
    // leave; the run records which one was missing.
    const permission = await whatsappGate({ client, workspaceId: workflow.owner, templateName, templateLanguage });
    if (!permission.ok) {
      result.skipped += 1;
      if (permission.reason === 'no-consent') result.noConsent += 1;
      else result.noTemplate += 1;
      if (!(await sendEmailFallback({ workflow, client, action, baseKey, result }))) result.skipped += 1;
      return false;
    }
    const connection = await WhatsAppConnection.findOne({ workspaceId: workflow.owner, status: 'connected' }).select('+accessToken').lean();
    if (!connection) {
      result.skipped += 1;
      if (!(await sendEmailFallback({ workflow, client, action, baseKey, result }))) result.skipped += 1;
      return false;
    }
    const key = { ...baseKey, channel: 'whatsapp' };
    if (await deliveryExists(key)) {
      result.duplicates += 1;
      return false;
    }
    const { contact, conversation } = await ensureConversation(workflow.owner, client.phone, client.name);
    const message = await sendOutboundTemplateMessage({
      connection,
      contact,
      conversation,
      templateName: permission.templateName,
      templateLanguage: permission.templateLanguage,
      bodyParams: [client.name, humanDocList(missing, settings.customDocTypes)],
      idempotencyKey: `ca-workflow-wa:${workflow._id}:${client._id}:${slot}:${index}`,
    });
    if (message && message.providerMessageId) {
      await recordDelivery(key);
      result.whatsappSent += 1;
    } else {
      result.skipped += 1;
      await sendEmailFallback({ workflow, client, action, baseKey, result });
    }
    return false;
  }

  throw new Error(`Unknown workflow action: ${action.type}`);
};

export const executeWorkflow = async ({ workflow, now = new Date(), slot }) => {
  const everyMinutes = workflow.schedule?.everyMinutes || DEFAULT_EVERY_MINUTES;
  const runSlot = slot ?? workflowSlot(now.getTime(), everyMinutes);
  const settings = await CaSettings.findOne({ owner: workflow.owner }).lean();
  const { clients, skipped } = await loadTriggerClients(workflow, now);

  const result = {
    clientsScanned: clients.length,
    matched: 0,
    notified: 0,
    tasksCreated: 0,
    emailsSent: 0,
    whatsappSent: 0,
    emailFallbacks: 0,
    emailFallbackFailed: 0,
    escalated: 0,
    stopped: 0,
    duplicates: 0,
    skipped: 0,
    noConsent: 0,
    noTemplate: 0,
  };
  if (skipped) result.skippedReason = skipped;

  const cache = new Map();

  for (const client of clients) {
    const missing = missingDocs(client);
    if (!matchesWorkflowConditions(workflow, client, missing)) continue;
    result.matched += 1;

    for (const [index, action] of (workflow.actions || []).entries()) {
      const stop = await runAction({ workflow, client, action, index, slot: runSlot, missing, settings, cache, result });
      if (stop) break;
    }
  }

  return result;
};

export const scanDueWorkflows = async (now = new Date()) => {
  const due = await CaWorkflow.find({
    archivedAt: null,
    enabled: true,
    $or: [
      { 'schedule.nextRunAt': null },
      { 'schedule.nextRunAt': { $lte: now } },
    ],
  }).limit(50).lean();

  let queued = 0;
  for (const workflow of due) {
    const everyMinutes = workflow.schedule?.everyMinutes || DEFAULT_EVERY_MINUTES;
    const slot = workflowSlot(now.getTime(), everyMinutes);
    const jobId = workflowJobId(workflow._id, now.getTime(), everyMinutes);
    try {
      await caWorkflowQueue.add('run', {
        workflowId: String(workflow._id),
        owner: String(workflow.owner),
        trigger: workflow.trigger,
        slot,
        source: 'schedule',
      }, { jobId, attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: 100, removeOnFail: 200 });
      await CaWorkflow.updateOne(
        { _id: workflow._id, 'schedule.nextRunAt': workflow.schedule?.nextRunAt || null },
        { $set: { 'schedule.nextRunAt': workflowNextRunAt(now, everyMinutes) } },
      );
      queued += 1;
    } catch (error) {
      console.error('[CA] workflow scheduling failed:', workflow._id, error?.message || String(error));
    }
  }
  return { due: due.length, queued };
};

export const recordWorkflowAttempt = async (job) => {
  const attempts = Number(job.attemptsMade || 0) + 1;
  const jobId = String(job.id);
  return CaWorkflowRun.findOneAndUpdate(
    { jobId },
    {
      $set: { status: 'running', attempts, lastAttemptAt: new Date() },
      $setOnInsert: {
        owner: job.data?.owner || null,
        workflow: job.data?.workflowId || null,
        trigger: job.data?.trigger || 'document.missing',
        jobId,
        slot: job.data?.slot ?? null,
        retryOf: job.data?.retryOf || null,
        source: job.data?.source === 'manual' ? 'manual' : 'schedule',
        startedAt: new Date(),
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
};

export const finishWorkflowRun = async (runId, status, { result = null, error = '' } = {}) =>
  CaWorkflowRun.updateOne(
    { _id: runId },
    {
      $set: {
        status,
        result,
        lastError: String(error || '').slice(0, 1000),
        finishedAt: new Date(),
      },
    },
  );

export const startCaWorkflowScheduler = async (intervalMs = 5 * 60 * 1000) => {
  try {
    await caWorkflowQueue.add('scan', {}, {
      jobId: 'ca-workflow-scan',
      repeat: { every: intervalMs },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caWorkflowQueue.add('scan', {}, {
      jobId: 'ca-workflow-scan-startup',
      delay: 7000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    console.log('[CA] workflow scan scheduled');
  } catch (error) {
    console.error('[CA] workflow scheduling failed:', error.message);
  }
};
