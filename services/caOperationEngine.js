import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaSettings from '../models/CaSettings.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';
import CaOperationEvent from '../models/CaOperationEvent.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import Flow from '../models/Flow.js';
import User from '../models/User.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import { caOperationQueue } from '../config/queue.js';
import { sendWorkflowEmail } from '../config/sendEmail.js';
import { launchCall } from '../controllers/telephonyController.js';
import { isWithinBusinessHours } from './caCore.js';
import { whatsappGate } from './caConsent.js';
import { notifyCa } from './caNotify.js';
import { sendOutboundTemplateMessage } from './whatsappOutbound.js';
import { channelAttemptState, eventCompletion, goalSatisfied, nextChannel, nextCycleEligibleAt, nextExecutionAfterAction, operationDocuments } from './caOperations.js';

const ACTIVE_EXECUTION_STATUSES = ['ready', 'active', 'waiting'];
const PROCESSING_LEASE_MS = 2 * 60_000;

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

const eventKeyFor = ({ eventKey, type, resourceId, clientId, occurredAt }) => String(eventKey || `${type}:${resourceId || clientId || 'workspace'}:${new Date(occurredAt || Date.now()).toISOString()}`).slice(0, 240);

const operationNotification = async (execution, message, dedupeKey) => {
  const operation = await CaOperation.findById(execution.operation).select('owner goal').lean();
  if (!operation) return;
  const client = await CaClient.findById(execution.client).select('name assignedEmployeeId').lean();
  const recipient = client?.assignedEmployeeId || operation.owner;
  await notifyCa({
    owner: operation.owner,
    recipient,
    client: execution.client,
    type: 'workflow',
    message,
    link: `/dashboard/ca/clients/${execution.client}`,
    dedupeKey,
  });
};

export const appendOperationEvent = async ({ owner, operation = null, execution = null, client = null, eventKey, type, source = 'system', payload = {}, occurredAt = new Date() }) => {
  if (!owner || !type) return { skipped: 'missing-event-fields' };
  const stableKey = eventKeyFor({ eventKey, type, resourceId: payload.resourceId, clientId: client, occurredAt });
  let event;
  try {
    event = await CaOperationEvent.create({ owner, operation, execution, client, eventKey: stableKey, type, source, payload, occurredAt });
  } catch (error) {
    if (error?.code === 11000) return { duplicate: true, eventKey: stableKey };
    throw error;
  }

  const eligibleStatuses = type === 'document.rejected'
    ? [...ACTIVE_EXECUTION_STATUSES, 'completed']
    : ACTIVE_EXECUTION_STATUSES;
  const filter = { owner, status: { $in: eligibleStatuses } };
  if (execution) filter._id = execution;
  if (operation) filter.operation = operation;
  if (client) filter.client = client;
  const executions = await CaOperationExecution.find(filter).limit(200);
  let updated = 0;
  for (const row of executions) {
    const operationRow = await CaOperation.findOne({ _id: row.operation, owner, status: { $in: ['active', 'paused'] } }).lean();
    if (!operationRow) continue;
    let outcome = eventCompletion({ operation: operationRow, eventType: type, payload, execution: row });
    if (outcome?.needsSatisfiedCheck) {
      // A group follow-up owes several documents. Receiving one closes the
      // execution only when nothing else is still pending for that client.
      const [clientRow, invoiceRow] = await Promise.all([
        CaClient.findById(row.client).lean(),
        operationRow.goal.kind === 'invoice_follow_up'
          ? CaInvoice.findOne({ _id: operationRow.goal.invoice, owner }).lean()
          : Promise.resolve(null),
      ]);
      outcome = goalSatisfied({ operation: operationRow, client: clientRow, invoice: invoiceRow, execution: row })
        ? { status: outcome.status, reason: outcome.reason }
        : null;
    }
    const update = { $set: { lastEvent: type, lastEventAt: occurredAt }, $unset: { processingUntil: 1 } };
    if (outcome) {
      update.$set.status = outcome.status;
      update.$set.stopReason = outcome.reason;
      if (outcome.nextEligibleAt) update.$set.nextEligibleAt = outcome.nextEligibleAt;
      if (outcome.nextActionIndex !== undefined) update.$set.nextActionIndex = outcome.nextActionIndex;
      if (outcome.rejectionReason !== undefined) update.$set.rejectionReason = outcome.rejectionReason;
      if (outcome.status === 'completed') {
        update.$set.completedAt = occurredAt;
        update.$set.completionEvidence = { eventId: event._id, type, payload: { ...payload, documentContents: undefined } };
      } else if (outcome.status === 'waiting') {
        update.$unset.completedAt = 1;
        update.$unset.completionEvidence = 1;
      }
      await CaOperationExecution.updateOne({ _id: row._id, status: { $in: eligibleStatuses } }, update);
      if (!event.operation && operationRow?._id) {
        await CaOperationEvent.updateOne({ _id: event._id }, { $set: { operation: operationRow._id, execution: row._id } }).catch(() => {});
      }
      updated += 1;
      const label = outcome.status === 'completed'
        ? `Operation completed for ${client ? 'the client' : 'the invoice'}.`
        : outcome.status === 'waiting'
          ? `Operation resumed: ${outcome.reason}`
          : `Operation stopped: ${outcome.reason}`;
      await operationNotification(row, label, `ca-operation:${row._id}:${outcome.status}`);
    } else {
      await CaOperationExecution.updateOne({ _id: row._id }, update);
    }
  }
  await CaOperationEvent.updateOne({ _id: event._id }, { $set: { processedAt: new Date(), result: `updated ${updated} execution${updated === 1 ? '' : 's'}` } });
  return { processed: true, updated, eventId: event._id };
};

export const recordOperationEvent = async (args) => appendOperationEvent(args);

// Controllers and webhooks publish facts; a logging failure must never break the
// user action or provider webhook that produced the fact.
export const publishOperationEvent = async (args) => {
  try {
    return await appendOperationEvent(args);
  } catch (error) {
    console.error('[CA] operation event publish failed:', error?.message || String(error));
    return { failed: true };
  }
};

const loadCurrentGoal = async (operation, client) => {
  if (operation.goal.kind !== 'invoice_follow_up') return { client, invoice: null };
  const invoice = await CaInvoice.findOne({ _id: operation.goal.invoice, owner: operation.owner, client: client._id }).lean();
  return { client, invoice };
};

const markTerminal = async (execution, status, reason, evidence = null) => {
  await CaOperationExecution.updateOne(
    { _id: execution._id },
    { $set: { status, stopReason: reason, completionEvidence: evidence, completedAt: ['completed', 'cancelled', 'exhausted', 'failed'].includes(status) ? new Date() : null }, $unset: { processingUntil: 1 } },
  );
};

const MAX_SLOT_RETRIES = 3;

// One durable row per scheduled action slot (execution + cycle + position +
// channel). Retries update that row instead of creating a new idempotency key,
// so two workers racing on the same slot cannot both reach the provider.
const recordAttempt = async ({ operation, execution, client, channel, actionIndex, now }) => {
  const idempotencyKey = `ca-operation:${execution._id}:${execution.cycle}:${actionIndex}:${channel}`;
  const existing = await CaOperationAttempt.findOne({ owner: operation.owner, idempotencyKey });
  if (existing) {
    if (existing.status === 'sent') return { attempt: existing, fresh: false, alreadySent: true };
    if (existing.status === 'sending') return { attempt: existing, fresh: false, uncertain: true };
    if (Number(existing.attemptNumber || 1) >= MAX_SLOT_RETRIES) return { attempt: existing, fresh: false, exhausted: true };
    const claimed = await CaOperationAttempt.findOneAndUpdate(
      { _id: existing._id, status: { $in: ['failed', 'skipped'] } },
      { $set: { status: 'sending', scheduledAt: now, reason: '', error: '' }, $inc: { attemptNumber: 1 } },
      { new: true },
    );
    if (claimed) return { attempt: claimed, fresh: true };
    return { attempt: await CaOperationAttempt.findById(existing._id), fresh: false, uncertain: true };
  }
  try {
    return {
      attempt: await CaOperationAttempt.create({ owner: operation.owner, operation: operation._id, execution: execution._id, client: client._id, cycle: execution.cycle, actionIndex, channel, idempotencyKey, attemptNumber: 1, scheduledAt: now }),
      fresh: true,
    };
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return { attempt: await CaOperationAttempt.findOne({ owner: operation.owner, idempotencyKey }), fresh: false, uncertain: true };
  }
};

const finishAttempt = async (attempt, patch) => {
  await CaOperationAttempt.updateOne({ _id: attempt._id }, { $set: patch });
};

const channelBlocked = async ({ operation, execution, reason, now, actionIndex }) => {
  await finishAttempt(execution._attempt, { status: 'skipped', reason });
  const hasFallback = actionIndex < operation.channels.length - 1;
  if (hasFallback) {
    await CaOperationExecution.updateOne({ _id: execution._id }, { $set: { status: 'waiting', nextActionIndex: actionIndex + 1, nextEligibleAt: new Date(now.getTime() + operation.schedule.intervalMinutes * 60_000), lastError: reason }, $unset: { processingUntil: 1 } });
    return { skipped: reason, fallback: true };
  }
  await markTerminal(execution, 'blocked', reason);
  await operationNotification(execution, `Operation is blocked: ${reason}`, `ca-operation:${execution._id}:blocked:${actionIndex}`);
  return { skipped: reason, blocked: true };
};

const sendAction = async ({ operation, execution, client, invoice, channel, settings, now, actionIndex = 0 }) => {
  const documentLabel = operation.goal.kind === 'document_collection'
    ? (operationDocuments(operation, execution).map((doc) => doc.replaceAll('_', ' ')).join(', ') || operation.goal.documentType || 'pending documents')
    : '';
  if (channel.kind === 'voice') {
    const agentId = channel.voiceAgentId || settings.voiceAgentId;
    if (!agentId) return { ok: false, reason: 'No approved voice agent is configured.' };
    const ownerUser = await User.findById(operation.owner).select('name email').lean();
    if (!ownerUser) return { ok: false, reason: 'Workspace owner account is unavailable.' };
    const agent = await Flow.exists({ _id: agentId, user_id: operation.owner, production: { $ne: false }, paused: { $ne: true } });
    if (!agent) return { ok: false, reason: 'The selected voice agent is unavailable.' };
    const data = await launchCall({
      user: ownerUser,
      agent_id: agentId,
      phone_number: client.phone,
      source: 'ca-operation',
      dynamicData: {
        ca_operation_id: String(operation._id),
        ca_operation_execution_id: String(execution._id),
        ca_client_id: String(client._id),
        client_name: client.name,
        operation_goal: operation.goal.kind,
        document_type: documentLabel,
        invoice_number: invoice?.invoiceNumber || '',
        outstanding_balance_paise: invoice ? Math.max(0, invoice.totalPaise - invoice.paidPaise) : undefined,
        rejection_reason: execution?.rejectionReason || '',
        is_rejection: Boolean(execution?.rejectionReason && execution?.lastEvent === 'document.rejected'),
      },
    });
    return { ok: true, providerReference: String(data?.room_name || data?.roomName || '') };
  }

  if (channel.kind === 'whatsapp') {
    const isRejection = execution?.lastEvent === 'document.rejected';
    const rejectionTemplate = settings?.templates?.docRejection;
    const useRejectionTemplate = isRejection && Boolean(rejectionTemplate?.name);
    const templateName = useRejectionTemplate ? rejectionTemplate.name : channel.templateName;
    const templateLanguage = useRejectionTemplate ? (rejectionTemplate.language || channel.templateLanguage) : channel.templateLanguage;
    const permission = await whatsappGate({ client, workspaceId: operation.owner, templateName, templateLanguage });
    if (!permission.ok) return { ok: false, reason: `WhatsApp blocked: ${permission.reason}.` };
    const connection = await WhatsAppConnection.findOne({ workspaceId: operation.owner, status: 'connected' }).select('+accessToken').lean();
    if (!connection) return { ok: false, reason: 'WhatsApp is not connected.' };
    const { contact, conversation } = await ensureConversation(operation.owner, client.phone, client.name);
    const params = useRejectionTemplate
      ? [client.name, documentLabel, String(execution?.rejectionReason || '')]
      : operation.goal.kind === 'document_collection'
        ? [client.name, documentLabel]
        : [client.name, invoice?.invoiceNumber || 'invoice'];
    const message = await sendOutboundTemplateMessage({
      connection,
      contact,
      conversation,
      templateName: permission.templateName,
      templateLanguage: permission.templateLanguage,
      bodyParams: params,
      idempotencyKey: `ca-operation-wa:${execution._id}:${execution.cycle}:${actionIndex ?? execution.nextActionIndex ?? 0}`,
    });
    if (message && message.providerMessageId) {
      return { ok: true, providerReference: String(message.providerMessageId || message.messageId || message._id || '') };
    }
    const detail = message?.error ? `: ${message.error}` : '.';
    return { ok: false, reason: `WhatsApp provider did not accept the message${detail}` };
  }

  const recipient = String(client.email || '').trim();
  if (!recipient) return { ok: false, reason: 'Client email is missing.' };
  const subject = operation.goal.kind === 'invoice_follow_up' ? `Follow-up for invoice ${invoice?.invoiceNumber || ''}` : `Follow-up for ${client.name}`;
  const text = operation.goal.kind === 'invoice_follow_up'
    ? `Hello ${client.name},\n\nInvoice ${invoice?.invoiceNumber || ''} has an outstanding balance of INR ${(Math.max(0, (invoice?.totalPaise || 0) - (invoice?.paidPaise || 0)) / 100).toFixed(2)}. Please contact the firm if you have already paid or need help.`
    : `Hello ${client.name},\n\nPlease share the ${operation.goal.documentType} requested by the firm.`;
  const delivery = await sendWorkflowEmail({ to: recipient, subject, text });
  return delivery?.sent ? { ok: true } : { ok: false, reason: delivery?.skipped || 'Email delivery failed.' };
};

export const executeOperation = async (executionId, now = new Date()) => {
  const lease = new Date(now.getTime() + PROCESSING_LEASE_MS);
  const execution = await CaOperationExecution.findOneAndUpdate(
    {
      _id: executionId,
      status: { $in: ACTIVE_EXECUTION_STATUSES },
      $and: [
        { $or: [{ processingUntil: null }, { processingUntil: { $lte: now } }] },
        { $or: [{ nextEligibleAt: null }, { nextEligibleAt: { $lte: now } }] },
      ],
    },
    { $set: { status: 'active', processingUntil: lease } },
    { new: true },
  );
  if (!execution) return { skipped: 'execution-busy' };
  try {
    return await runClaimedExecution(execution, now);
  } finally {
    await CaOperationExecution.updateOne({ _id: execution._id, processingUntil: lease }, { $unset: { processingUntil: 1 } }).catch(() => {});
  }
};

const runClaimedExecution = async (execution, now) => {
  const operation = await CaOperation.findOne({ _id: execution.operation, owner: execution.owner }).lean();
  if (!operation || operation.status !== 'active') {
    await markTerminal(execution, operation?.status === 'stopped' ? 'cancelled' : 'paused', operation ? 'Operation is paused.' : 'Operation no longer exists.');
    return { skipped: 'operation-not-active' };
  }
  const settings = await CaSettings.findOne({ owner: operation.owner }).lean();
  if (settings?.automationPaused) {
    await CaOperationExecution.updateOne({ _id: execution._id }, { $set: { status: 'paused', lastError: 'Workspace automation is paused.' }, $unset: { processingUntil: 1 } });
    return { skipped: 'workspace-paused' };
  }
  const client = await CaClient.findOne({ _id: execution.client, owner: operation.owner });
  if (!client) {
    await markTerminal(execution, 'cancelled', 'Client was archived or removed.');
    return { skipped: 'client-not-found' };
  }
  if (client.archivedAt) {
    await markTerminal(execution, 'cancelled', 'Client is archived.');
    return { skipped: 'client-archived' };
  }
  const { invoice } = await loadCurrentGoal(operation, client);
  if (goalSatisfied({ operation, client, invoice, execution })) {
    await markTerminal(execution, 'completed', 'Goal already satisfied.', { source: 'pre-send-recheck', checkedAt: now });
    await operationNotification(execution, `Operation completed for ${client.name}; no follow-up was sent.`, `ca-operation:${execution._id}:completed`);
    return { completed: true, skipped: 'goal-already-satisfied' };
  }
  const durationLimit = operation.activatedAt ? new Date(new Date(operation.activatedAt).getTime() + operation.schedule.maxDurationDays * 86_400_000) : null;
  if (durationLimit && now >= durationLimit) {
    await markTerminal(execution, 'exhausted', 'Maximum operation duration reached.');
    await operationNotification(execution, `Operation exhausted for ${client.name}. Human review is needed.`, `ca-operation:${execution._id}:exhausted`);
    return { skipped: 'duration-exhausted' };
  }
  if (!isWithinBusinessHours({ timezone: operation.schedule.timezone, businessStart: operation.schedule.businessStart, businessEnd: operation.schedule.businessEnd }, now)) {
    const nextEligibleAt = nextCycleEligibleAt({
      now,
      intervalMinutes: operation.schedule.intervalMinutes,
      slotOffsetMs: execution.slotOffsetMs,
      anchor: operation.activatedAt,
    });
    await CaOperationExecution.updateOne({ _id: execution._id }, { $set: { status: 'waiting', nextEligibleAt, lastError: 'Outside the configured local business hours.' }, $unset: { processingUntil: 1 } });
    return { skipped: 'outside-business-hours' };
  }

  const channels = Array.isArray(operation.channels) && operation.channels.length ? operation.channels : [];
  if (!channels.length) {
    await markTerminal(execution, 'failed', 'Operation has no remaining channel.');
    return { skipped: 'no-channel' };
  }

  let exhaustedCount = 0;
  const eligibleChannels = [];
  for (let i = 0; i < channels.length; i++) {
    const ch = channels[i];
    const state = channelAttemptState({
      failures: execution.channelFailures?.[ch.kind] || 0,
      cap: operation.attemptCaps?.[ch.kind] || 3,
    });
    if (state.exhausted) {
      exhaustedCount += 1;
    } else {
      eligibleChannels.push({ channel: ch, actionIndex: i });
    }
  }

  if (exhaustedCount === channels.length) {
    await markTerminal(execution, 'exhausted', 'Maximum consecutive failures reached on all channels.');
    await operationNotification(execution, `Operation exhausted its consecutive failures for ${client.name}. Human review is needed.`, `ca-operation:${execution._id}:exhausted:all`);
    return { skipped: 'attempt-cap' };
  }

  const results = [];
  const counterIncrements = {};
  const failureIncrements = {};
  const failureResets = new Set();

  for (const { channel, actionIndex } of eligibleChannels) {
    const claim = await recordAttempt({ operation, execution, client, channel: channel.kind, actionIndex, now });
    if (!claim.fresh && claim.uncertain) {
      results.push({ channel: channel.kind, status: 'uncertain' });
      continue;
    }
    if (!claim.fresh && claim.alreadySent) {
      failureResets.add(channel.kind);
      results.push({ channel: channel.kind, status: 'already-sent' });
      continue;
    }
    if (!claim.fresh && claim.exhausted) {
      failureIncrements[channel.kind] = (failureIncrements[channel.kind] || 0) + 1;
      results.push({ channel: channel.kind, status: 'exhausted' });
      continue;
    }

    const result = await sendAction({ operation, execution, client, invoice, channel, settings: settings || {}, now, actionIndex }).catch((error) => ({
      ok: false,
      reason: String(error?.message || error).slice(0, 400),
      error: true,
    }));

    if (!result.ok) {
      await finishAttempt(claim.attempt, {
        status: result.error ? 'failed' : 'skipped',
        reason: result.reason,
        error: result.error ? result.reason : '',
      });
      failureIncrements[channel.kind] = (failureIncrements[channel.kind] || 0) + 1;
      results.push({ channel: channel.kind, status: 'failed', reason: result.reason });
    } else {
      await finishAttempt(claim.attempt, {
        status: 'sent',
        providerReference: result.providerReference || '',
        sentAt: now,
        reason: '',
      });
      failureResets.add(channel.kind);
      counterIncrements[`counters.${channel.kind}`] = (counterIncrements[`counters.${channel.kind}`] || 0) + 1;
      results.push({ channel: channel.kind, status: 'sent', providerReference: result.providerReference });
    }
  }

  const sentList = results.filter((r) => r.status === 'sent');
  const failedList = results.filter((r) => r.status === 'failed');
  const nextEligibleAt = nextCycleEligibleAt({
    now,
    intervalMinutes: operation.schedule?.intervalMinutes,
    slotOffsetMs: execution.slotOffsetMs,
    anchor: operation.activatedAt,
  });

  const updateDoc = {
    $set: {
      status: 'waiting',
      cycle: Number(execution.cycle || 0) + 1,
      nextActionIndex: 0,
      nextEligibleAt,
      lastEvent: sentList.length ? `action.${sentList.map((r) => r.channel).join('+')}.sent` : (failedList[0]?.reason ? 'action.failed' : 'action.skipped'),
      lastEventAt: now,
      lastError: failedList.length ? failedList.map((f) => `${f.channel}: ${f.reason}`).join('; ') : '',
    },
    $unset: { processingUntil: 1 },
  };

  for (const kind of failureResets) delete failureIncrements[kind];
  for (const kind of failureResets) updateDoc.$set[`channelFailures.${kind}`] = 0;
  const increments = { ...counterIncrements };
  for (const [kind, count] of Object.entries(failureIncrements)) increments[`channelFailures.${kind}`] = count;
  if (Object.keys(increments).length) {
    updateDoc.$inc = increments;
  }

  await CaOperationExecution.updateOne({ _id: execution._id }, updateDoc);

  return {
    sent: sentList.length > 0,
    channels: results,
    nextEligibleAt,
  };
};

export const scanDueOperations = async ({ now = new Date(), limit = 100 } = {}) => {
  const due = await CaOperationExecution.find({
    status: { $in: ACTIVE_EXECUTION_STATUSES },
    $or: [{ nextEligibleAt: null }, { nextEligibleAt: { $lte: now } }],
    $and: [{ $or: [{ processingUntil: null }, { processingUntil: { $lte: now } }] }],
  }).sort({ nextEligibleAt: 1, createdAt: 1 }).limit(limit).select('_id').lean();
  let queued = 0;
  for (const execution of due) {
    // The worker claims the execution atomically, so a repeated scan or a
    // second API instance cannot turn the same due row into two sends.
    await caOperationQueue.add('execute', { executionId: String(execution._id) }, { attempts: 2, backoff: { type: 'exponential', delay: 15_000 }, removeOnComplete: 200, removeOnFail: 500 });
    queued += 1;
  }
  return { queued };
};

export const startCaOperationScheduler = async (intervalMs = 60_000) => {
  try {
    await caOperationQueue.add('scan', {}, { jobId: 'ca-operation-scan', repeat: { every: intervalMs }, removeOnComplete: true, removeOnFail: 100 });
    await caOperationQueue.add('scan', {}, { jobId: 'ca-operation-scan-startup', delay: 10_000, removeOnComplete: true, removeOnFail: 100 });
    console.log('[CA] operation queue scheduled');
  } catch (error) {
    console.error('[CA] operation scheduling failed:', error.message);
  }
};
