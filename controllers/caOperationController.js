import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaSettings from '../models/CaSettings.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';
import CaOperationEvent from '../models/CaOperationEvent.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import CallLog from '../models/CallLogs.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import Flow from '../models/Flow.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { enqueueExecution, pauseOperationRow, resumeOperationRow, stopOperationRow } from '../services/caOperationControl.js';
import { publishOperationEvent } from '../services/caOperationEngine.js';
import { loadPlannerContext, planCaOperation } from '../services/caOperationPlanner.js';
import { normalizeOperationInput, normalizeOperationUpdate, computeStaggerMs } from '../services/caOperations.js';
import { audienceSkipReason, buildAudiencePlan, loadEngagements, pendingDocuments } from '../services/caOperationAudience.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const operationQuery = (req, id) => ({ _id: validId(id), owner: req.caOwner });

// Explicitly selected clients with an explicit document list are honoured even
// when the document is not on that client's checklist. Service-wide audiences
// and "all pending documents" keep the checklist-based rules.
const forceGroupDocuments = (goal = {}) => Boolean(
  goal.mode === 'group'
  && !String(goal.service || '').trim()
  && goal.allPendingDocs !== true
  && Array.isArray(goal.documents)
  && goal.documents.length,
);

const serializeSkipped = (rows = []) => rows.map((row) => ({
  client: row?.client ? String(row.client) : '',
  name: row?.name || '',
  reason: row?.reason || '',
}));

const summarizeExecutions = (rows = []) => {
  const summary = { total: rows.length, ready: 0, active: 0, waiting: 0, paused: 0, completed: 0, blocked: 0, disputed: 0, exhausted: 0, cancelled: 0, failed: 0, remaining: 0 };
  for (const row of rows) summary[row.status] = (summary[row.status] || 0) + 1;
  summary.remaining = rows.filter((row) => !['completed', 'cancelled', 'exhausted', 'failed'].includes(row.status)).length;
  return summary;
};

const serialize = (row) => ({
  _id: row._id,
  name: row.name,
  instruction: row.instruction || '',
  schemaVersion: row.schemaVersion,
  status: row.status,
  goal: {
    ...row.goal,
    client: row.goal?.client && typeof row.goal.client === 'object' ? { _id: row.goal.client._id, name: row.goal.client.name, phone: row.goal.client.phone, email: row.goal.client.email } : row.goal?.client,
    invoice: row.goal?.invoice && typeof row.goal.invoice === 'object' ? { _id: row.goal.invoice._id, invoiceNumber: row.goal.invoice.invoiceNumber, status: row.goal.invoice.status, dueAt: row.goal.invoice.dueAt, totalPaise: row.goal.invoice.totalPaise, paidPaise: row.goal.invoice.paidPaise } : row.goal?.invoice,
  },
  channels: (row.channels || []).map((channel) => ({ kind: channel.kind, voiceAgentId: channel.voiceAgentId || null, templateName: channel.templateName || '', templateLanguage: channel.templateLanguage || 'en' })),
  schedule: row.schedule,
  attemptCaps: row.attemptCaps,
  escalation: row.escalation,
  audienceSkipped: serializeSkipped(row.audienceSkipped || []),
  activatedAt: row.activatedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  execution: row.execution || null,
  executionSummary: row.executionSummary || null,
});

const findOperation = async (req, id) => {
  const row = await CaOperation.findOne(operationQuery(req, id));
  if (!row) throw new ErrorHandler(404, 'Operation not found');
  return row;
};

const scopedClient = async (req, id) => {
  const client = await CaClient.findOne({ _id: validId(id), owner: req.caOwner, archivedAt: null, ...req.caClientScope });
  if (!client) throw new ErrorHandler(404, 'Client not found in your workspace scope');
  return client;
};

const prepareChannels = async (req, channels, settings) => {
  const result = [];
  for (const channel of channels) {
    const normalized = { ...channel };
    if (channel.kind === 'voice') {
      const agentId = channel.voiceAgentId || settings.voiceAgentId;
      if (!agentId) throw new ErrorHandler(400, 'Choose a voice agent before using voice follow-ups');
      validId(agentId);
      const agent = await Flow.exists({ _id: agentId, user_id: req.caOwner, production: { $ne: false }, paused: { $ne: true } });
      if (!agent) throw new ErrorHandler(400, 'The selected voice agent is unavailable in this workspace');
      normalized.voiceAgentId = agentId;
    }
    if (channel.kind === 'whatsapp' && !channel.templateName) {
      normalized.templateName = settings.templates?.docReminder?.name || '';
      normalized.templateLanguage = settings.templates?.docReminder?.language || 'en';
    }
    result.push(normalized);
  }
  return result;
};

export const listOperations = async (req, res) => {
  const filter = { owner: req.caOwner };
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.clientId) {
    const cid = validId(req.query.clientId);
    const executions = await CaOperationExecution.find({ owner: req.caOwner, client: cid }).distinct('operation');
    const orConditions = [
      { 'goal.client': cid },
      { 'goal.clients': cid },
    ];
    if (executions.length > 0) {
      orConditions.push({ _id: { $in: executions } });
    }
    filter.$or = orConditions;
  }
  const rows = await CaOperation.find(filter)
    .populate('goal.client', 'name phone email archivedAt')
    .populate('goal.invoice', 'invoiceNumber status dueAt totalPaise paidPaise')
    .sort({ updatedAt: -1 })
    .limit(100)
    .lean();
  const executions = await CaOperationExecution.find({ owner: req.caOwner, operation: { $in: rows.map((row) => row._id) } }).lean();
  const byOperation = new Map();
  for (const execution of executions) {
    const key = String(execution.operation);
    if (!byOperation.has(key)) byOperation.set(key, []);
    byOperation.get(key).push(execution);
  }
  res.json({ success: true, data: { operations: rows.map((row) => {
    const list = byOperation.get(String(row._id)) || [];
    return serialize({ ...row, execution: list[0] || null, executionSummary: list.length ? summarizeExecutions(list) : null });
  }) } });
};

export const getOperation = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  await row.populate('goal.client', 'name phone email archivedAt');
  await row.populate('goal.invoice', 'invoiceNumber status dueAt totalPaise paidPaise');
  const executions = await CaOperationExecution.find({ owner: req.caOwner, operation: row._id }).lean();
  res.json({ success: true, data: serialize({ ...row.toObject(), execution: executions[0] || null, executionSummary: executions.length ? summarizeExecutions(executions) : null }) });
};

export const planOperation = async (req, res) => {
  const instruction = String(req.body?.instruction || '').trim().slice(0, 2000);
  if (instruction.length < 5) throw new ErrorHandler(400, 'Describe the follow-up you want in a sentence or two');
  const targetClientId = req.body?.clientId ? validId(req.body.clientId) : null;
  if (targetClientId) {
    await scopedClient(req, targetClientId);
  }
  const context = await loadPlannerContext({ owner: req.caOwner, clientScope: req.caClientScope, targetClientId });
  const result = await planCaOperation({ instruction, context, targetClientId });
  if (result.ok && result.proposal?.goal?.mode === 'group') {
    if (targetClientId) {
      result.proposal.goal.mode = 'single';
      result.proposal.goal.client = targetClientId;
      delete result.proposal.goal.service;
      delete result.proposal.goal.clients;
    } else {
      // The planner context is capped; resolve the authoritative audience from
      // the database so the review screen shows the true client and document
      // counts and saves the complete list.
      const forceDocuments = forceGroupDocuments(result.proposal.goal);
      const audience = await buildAudiencePlan({
        owner: req.caOwner,
        clientScope: req.caClientScope,
        mode: 'group',
        service: result.proposal.goal.service,
        clientIds: result.proposal.goal.clients,
        documents: result.proposal.goal.documents,
        allPendingDocs: result.proposal.goal.allPendingDocs,
        forceDocuments,
      });
      result.audienceSummary = {
        mode: result.proposal.goal.service ? 'service' : 'clients',
        service: result.proposal.goal.service,
        clientCount: audience.eligibleCount,
        selectedCount: audience.clients.length,
        totalMatching: audience.total,
        documentCount: audience.documentCount,
        capped: audience.capped,
        sample: audience.eligible.slice(0, 5).map((row) => row.client.name),
        skipped: serializeSkipped(audience.skipped),
      };
      result.proposal.goal.clients = audience.clients.map((row) => String(row.client._id));
      if (!audience.eligibleCount) {
        result.ok = false;
        result.unresolved = [...new Set([...(result.unresolved || []), 'Every matching client has already submitted the requested documents.'])];
      }
    }
  }
  await auditCa(req, 'operation.plan', 'operation', '', { resolved: result.ok, unresolved: result.unresolved.length, clientId: targetClientId });
  res.json({ success: true, data: result });
};

export const previewOperation = async (req, res) => {
  const goal = req.body?.goal && typeof req.body.goal === 'object' ? req.body.goal : {};
  const mode = goal.mode === 'group' ? 'group' : 'single';
  if (mode === 'single') {
    res.json({ success: true, data: { mode, clientCount: 1, totalMatching: 1, eligible: 1, documentCount: goal.documentType ? 1 : 0, capped: false, sample: [] } });
    return;
  }
  const audience = await buildAudiencePlan({
    owner: req.caOwner,
    clientScope: req.caClientScope,
    mode: 'group',
    service: String(goal.service || '').trim(),
    clientIds: Array.isArray(goal.clients) ? goal.clients : [],
    documents: Array.isArray(goal.documents) ? goal.documents : [],
    allPendingDocs: goal.allPendingDocs === true,
    forceDocuments: forceGroupDocuments({ ...goal, mode: 'group' }),
  });
  res.json({
    success: true,
    data: {
      mode: 'group',
      service: String(goal.service || '').trim(),
      clientCount: audience.eligibleCount,
      selectedCount: audience.clients.length,
      totalMatching: audience.total,
      eligible: audience.eligibleCount,
      documentCount: audience.documentCount,
      capped: audience.capped,
      sample: audience.eligible.slice(0, 5).map((row) => row.client.name),
      skipped: serializeSkipped(audience.skipped),
    },
  });
};

export const createOperation = async (req, res) => {
  const settings = await CaSettings.findOne({ owner: req.caOwner }).lean() || { templates: {}, operationDefaults: {} };
  const parsed = normalizeOperationInput(req.body || {}, { ...settings.operationDefaults, timezone: settings.timezone, businessStart: settings.businessStart, businessEnd: settings.businessEnd });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  if (parsed.operation.goal.mode === 'group') {
    const forceDocuments = forceGroupDocuments(parsed.operation.goal);
    const audience = await buildAudiencePlan({
      owner: req.caOwner,
      clientScope: req.caClientScope,
      mode: 'group',
      service: parsed.operation.goal.service,
      clientIds: parsed.operation.goal.clients,
      documents: parsed.operation.goal.documents,
      allPendingDocs: parsed.operation.goal.allPendingDocs,
      forceDocuments,
    });
    if (!audience.total) throw new ErrorHandler(400, 'No clients match that audience in your workspace');
    if (!audience.eligibleCount) throw new ErrorHandler(400, 'Every matching client has already submitted the requested documents');
    parsed.operation.goal.clients = audience.clients.map((row) => String(row.client._id));
    parsed.operation.audienceSkipped = audience.skipped.map((row) => ({
      client: mongoose.isValidObjectId(row.client) ? row.client : null,
      name: row.name,
      reason: row.reason,
    }));
    if (parsed.operation.goal.allPendingDocs) parsed.operation.goal.documents = [...new Set(audience.eligible.flatMap((row) => row.pending))];
    parsed.operation.channels = await prepareChannels(req, parsed.operation.channels, settings);
    parsed.operation.branchId = null;
    parsed.operation.owner = req.caOwner;
    parsed.operation.createdBy = req.user?._id || null;
    const row = await CaOperation.create(parsed.operation);
    await auditCa(req, 'operation.create', 'operation', row._id, { goal: row.goal.kind, audience: { mode: 'group', service: row.goal.service, clients: row.goal.clients.length } });
    res.status(201).json({ success: true, data: serialize(row.toObject()) });
    return;
  }

  const client = await scopedClient(req, parsed.operation.goal.client);
  let invoice = null;
  if (parsed.operation.goal.kind === 'document_collection') {
    if (!client.requiredDocs.some((doc) => String(doc).toUpperCase() === parsed.operation.goal.documentType.toUpperCase())) throw new ErrorHandler(400, 'That document is not requested for this client');
  } else {
    invoice = await CaInvoice.findOne({ _id: validId(parsed.operation.goal.invoice), owner: req.caOwner, client: client._id }).lean();
    if (!invoice) throw new ErrorHandler(404, 'Invoice not found for this client');
  }
  parsed.operation.channels = await prepareChannels(req, parsed.operation.channels, settings);
  parsed.operation.branchId = client.branchId || null;
  parsed.operation.owner = req.caOwner;
  parsed.operation.createdBy = req.user?._id || null;
  const row = await CaOperation.create(parsed.operation);
  await auditCa(req, 'operation.create', 'operation', row._id, { goal: row.goal.kind, clientId: client._id, invoiceId: invoice?._id || null });
  await row.populate('goal.client', 'name phone email archivedAt');
  await row.populate('goal.invoice', 'invoiceNumber status dueAt totalPaise paidPaise');
  res.status(201).json({ success: true, data: serialize(row.toObject()) });
};

export const updateOperation = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  const settings = await CaSettings.findOne({ owner: req.caOwner }).lean() || { templates: {}, operationDefaults: {} };

  const parsed = normalizeOperationUpdate(req.body || {}, row, {
    ...settings.operationDefaults,
    timezone: settings.timezone,
    businessStart: settings.businessStart,
    businessEnd: settings.businessEnd,
  });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  const updates = { ...parsed.updates };

  if (updates.channels) {
    updates.channels = await prepareChannels(req, updates.channels, settings);
  }

  const updatedRow = await CaOperation.findOneAndUpdate(
    { _id: row._id, owner: req.caOwner },
    { $set: updates },
    { new: true }
  );

  // If schedule interval changed on an active operation, update waiting executions
  if (updates['schedule.intervalMinutes']) {
    const newIntervalMinutes = updates['schedule.intervalMinutes'];
    const now = new Date();
    const maxNextEligible = new Date(now.getTime() + newIntervalMinutes * 60_000);
    await CaOperationExecution.updateMany(
      {
        owner: req.caOwner,
        operation: row._id,
        status: 'waiting',
        nextEligibleAt: { $gt: maxNextEligible },
      },
      {
        $set: { nextEligibleAt: maxNextEligible },
      }
    );
  }

  // If channels were updated, clamp nextActionIndex on waiting/active executions
  if (updates.channels && updates.channels.length > 0) {
    const maxIndex = updates.channels.length - 1;
    await CaOperationExecution.updateMany(
      {
        owner: req.caOwner,
        operation: row._id,
        nextActionIndex: { $gt: maxIndex },
      },
      {
        $set: { nextActionIndex: 0 },
      }
    );
  }

  // If group operation documents were updated, update execution documents
  if (row.goal?.mode === 'group' && updates['goal.documents']) {
    await CaOperationExecution.updateMany(
      {
        owner: req.caOwner,
        operation: row._id,
        status: { $in: ['ready', 'active', 'waiting', 'paused'] },
      },
      {
        $set: { documents: updates['goal.documents'] },
      }
    );
  }

  await publishOperationEvent({
    owner: req.caOwner,
    operation: row._id,
    type: 'operation.updated',
    source: 'staff',
    eventKey: `operation:${row._id}:updated:${Date.now()}`,
    payload: { actorId: req.user?._id || null, changedFields: Object.keys(updates) },
  });

  await auditCa(req, 'operation.update', 'operation', row._id, { changedFields: Object.keys(updates) });

  await updatedRow.populate('goal.client', 'name phone email archivedAt');
  await updatedRow.populate('goal.invoice', 'invoiceNumber status dueAt totalPaise paidPaise');
  const executions = await CaOperationExecution.find({ owner: req.caOwner, operation: row._id }).lean();

  res.json({
    success: true,
    data: serialize({
      ...updatedRow.toObject(),
      execution: executions[0] || null,
      executionSummary: executions.length ? summarizeExecutions(executions) : null,
    }),
  });
};

export const activateOperation = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  if (row.status !== 'ready') throw new ErrorHandler(409, 'This operation has already been activated or stopped');
  const now = new Date();

  if (row.goal.mode === 'group') {
    const clients = await CaClient.find({ _id: { $in: row.goal.clients || [] }, owner: req.caOwner, archivedAt: null, ...req.caClientScope })
      .select('_id name branchId receivedDocs requiredDocs')
      .lean();
    const engagements = await loadEngagements(req.caOwner, clients.map((client) => client._id));
    const forceDocuments = forceGroupDocuments(row.goal);
    const eligible = [];
    const skipped = [];
    for (const client of clients) {
      const pending = pendingDocuments({
        client,
        engagements: engagements.get(String(client._id)) || [],
        service: row.goal.service,
        documents: row.goal.documents,
        allPendingDocs: row.goal.allPendingDocs,
        forceDocuments,
      });
      if (pending.length) {
        eligible.push({ client, pending });
        continue;
      }
      skipped.push({
        client: client._id,
        name: client.name,
        reason: audienceSkipReason({
          client,
          documents: row.goal.documents,
          allPendingDocs: row.goal.allPendingDocs,
          forceDocuments,
        }),
      });
    }
    const resolvedIds = new Set(clients.map((client) => String(client._id)));
    for (const id of row.goal.clients || []) {
      if (!resolvedIds.has(String(id)) && mongoose.isValidObjectId(id)) skipped.push({ client: id, name: '', reason: 'archived_or_missing' });
    }
    if (!eligible.length) {
      await CaOperation.updateOne({ _id: row._id }, { $set: { audienceSkipped: skipped } });
      throw new ErrorHandler(409, 'All matching clients have already submitted the requested documents');
    }
    const claimed = await CaOperation.findOneAndUpdate({ _id: row._id, owner: req.caOwner, status: 'ready' }, { $set: { status: 'active', activatedAt: now, activatedBy: req.user?._id || null, 'schedule.nextRunAt': now } }, { new: true });
    if (!claimed) throw new ErrorHandler(409, 'This operation was activated by another request');
    // One isolated execution per client. The unique {operation, client} index
    // makes activation idempotent, and a short stagger avoids a call storm while
    // keeping the whole audience inside the same cycle.
    const staggerMs = computeStaggerMs({ intervalMinutes: row.schedule?.intervalMinutes, count: eligible.length });
    await CaOperationExecution.bulkWrite(eligible.map((entry, index) => ({
      updateOne: {
        filter: { operation: row._id, client: entry.client._id },
        update: {
          $setOnInsert: {
            owner: req.caOwner,
            branchId: entry.client.branchId || null,
            operation: row._id,
            client: entry.client._id,
            status: 'active',
            nextEligibleAt: new Date(now.getTime() + index * staggerMs),
            slotOffsetMs: index * staggerMs,
            startedAt: now,
            documents: entry.pending,
          },
        },
        upsert: true,
      },
    })), { ordered: false });
    await CaOperation.updateOne({ _id: row._id }, { $set: { audienceSkipped: skipped } });
    claimed.audienceSkipped = skipped;
    await publishOperationEvent({ owner: req.caOwner, operation: row._id, eventKey: `operation:${row._id}:activated`, type: 'operation.activated', source: 'staff', payload: { actorId: req.user?._id || null, clients: eligible.length, skipped: skipped.length } });
    await auditCa(req, 'operation.activate', 'operation', row._id, { clients: eligible.length, skipped: skipped.length });
    const executions = await CaOperationExecution.find({ owner: req.caOwner, operation: row._id }).lean();
    await Promise.all(executions.map((execution) => enqueueExecution(execution)));
    res.status(202).json({ success: true, data: serialize({ ...claimed.toObject(), execution: executions[0] || null, executionSummary: summarizeExecutions(executions) }) });
    return;
  }

  const client = await scopedClient(req, row.goal.client);
  if (row.goal.kind === 'invoice_follow_up' && !await CaInvoice.exists({ _id: row.goal.invoice, owner: req.caOwner, client: client._id })) throw new ErrorHandler(400, 'The invoice is no longer available for this client');
  const claimed = await CaOperation.findOneAndUpdate({ _id: row._id, owner: req.caOwner, status: 'ready' }, { $set: { status: 'active', activatedAt: now, activatedBy: req.user?._id || null, 'schedule.nextRunAt': now } }, { new: true });
  if (!claimed) throw new ErrorHandler(409, 'This operation was activated by another request');
  const execution = await CaOperationExecution.create({ owner: req.caOwner, branchId: client.branchId || null, operation: row._id, client: client._id, status: 'active', nextEligibleAt: now, startedAt: now });
  await publishOperationEvent({ owner: req.caOwner, operation: row._id, execution: execution._id, client: client._id, eventKey: `operation:${row._id}:activated`, type: 'operation.activated', source: 'staff', payload: { actorId: req.user?._id || null } });
  await enqueueExecution(execution);
  await auditCa(req, 'operation.activate', 'operation', row._id, { executionId: execution._id });
  const populated = await CaOperation.findById(row._id).populate('goal.client', 'name phone email archivedAt').populate('goal.invoice', 'invoiceNumber status dueAt totalPaise paidPaise').lean();
  res.status(202).json({ success: true, data: serialize({ ...populated, execution: execution.toObject() }) });
};

export const pauseOperation = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  await pauseOperationRow(req, row);
  res.json({ success: true, data: { paused: true } });
};

export const resumeOperation = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  await resumeOperationRow(req, row);
  res.json({ success: true, data: { resumed: true } });
};

export const stopOperation = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  await stopOperationRow(req, row, req.body?.reason);
  res.json({ success: true, data: { stopped: true } });
};

export const stopExecution = async (req, res) => {
  const row = await findOperation(req, req.params.id);
  const execution = await CaOperationExecution.findOne({
    _id: validId(req.params.executionId),
    operation: row._id,
    owner: req.caOwner,
  });
  if (!execution) throw new ErrorHandler(404, 'Operation execution not found');
  if (['cancelled', 'completed'].includes(execution.status)) {
    throw new ErrorHandler(409, 'This client task is already stopped or completed');
  }
  const reason = String(req.body?.reason || 'Stopped by staff').trim().slice(0, 240);
  const now = new Date();
  await CaOperationExecution.updateOne(
    { _id: execution._id, owner: req.caOwner },
    { $set: { status: 'cancelled', stoppedAt: now, stopReason: reason }, $unset: { processingUntil: 1 } }
  );
  await publishOperationEvent({
    owner: req.caOwner,
    operation: row._id,
    execution: execution._id,
    client: execution.client,
    type: 'operation.stopped',
    source: 'staff',
    eventKey: `execution:${execution._id}:stopped:${now.getTime()}`,
    payload: { actorId: req.user?._id || null, reason },
  });
  await auditCa(req, 'operation.execution_stop', 'operation_execution', execution._id, { operationId: row._id, reason });
  res.json({ success: true, data: { stopped: true } });
};

export const getOperationHistory = async (req, res) => {
  const operation = await findOperation(req, req.params.id);
  const executionFilter = { owner: req.caOwner, operation: operation._id };
  if (req.query.clientId) executionFilter.client = validId(req.query.clientId);
  const executions = await CaOperationExecution.find(executionFilter).populate('client', 'name phone email').lean();
  const execution = executions[0] || null;
  const attemptFilter = { owner: req.caOwner, operation: operation._id };
  if (executions.length) attemptFilter.execution = { $in: executions.map((row) => row._id) };
  const clientIds = executions.map((e) => (e.client && typeof e.client === 'object' ? e.client._id : e.client)).filter(Boolean);
  const executionIds = executions.map((e) => e._id).filter(Boolean);

  // Documents, replies and payments from the client count only while this operation was running
  // (from activation until it stopped). Without this limit a new operation would show the client's
  // entire earlier history, which belongs to other operations or to none.
  const lifetime = {};
  if (operation.activatedAt) lifetime.$gte = operation.activatedAt;
  if (operation.stoppedAt) lifetime.$lte = operation.stoppedAt;
  const clientActivity = operation.activatedAt && clientIds.length
    ? [{
      client: { $in: clientIds },
      type: { $in: ['document.received', 'document.verified', 'document.rejected', 'client.message_received', 'invoice.paid'] },
      occurredAt: lifetime,
    }]
    : [];

  const eventFilter = {
    owner: req.caOwner,
    $or: [
      { operation: operation._id },
      ...(executionIds.length ? [{ execution: { $in: executionIds } }] : []),
      ...clientActivity,
    ],
  };

  const [rawEvents, attempts] = await Promise.all([
    CaOperationEvent.find(eventFilter).sort({ occurredAt: -1 }).limit(200).lean(),
    CaOperationAttempt.find(attemptFilter).populate('client', 'name phone email').sort({ createdAt: -1 }).limit(200).lean(),
  ]);

  const clientsWithDocs = clientIds.length
    ? await CaClient.find({ _id: { $in: clientIds } }).select('_id name receivedDocs').lean()
    : [];
  const clientDocMap = {};
  for (const c of clientsWithDocs) {
    clientDocMap[String(c._id)] = c.receivedDocs || [];
  }

  const events = rawEvents.map((evt) => {
    if (evt.type && evt.type.startsWith('document.') && evt.payload) {
      const docs = clientDocMap[String(evt.client)] || [];
      const resId = String(evt.payload.resourceId || '');
      const docType = String(evt.payload.docType || '').toUpperCase();
      const matchedDoc = docs.find((d) => 
        (resId && String(d.mediaId) === resId) ||
        (docType && String(d.docType || '').toUpperCase() === docType)
      );
      if (matchedDoc) {
        return {
          ...evt,
          document: {
            _id: matchedDoc._id,
            docType: matchedDoc.docType,
            filename: matchedDoc.filename,
            extractedId: matchedDoc.extractedId,
            status: matchedDoc.status,
            holderName: matchedDoc.verification?.holderName || '',
            verificationStatus: matchedDoc.verification?.status || '',
            confidence: matchedDoc.verification?.confidence,
            reason: matchedDoc.verification?.reason || '',
            storage: matchedDoc.storage,
            receivedAt: matchedDoc.receivedAt,
          },
        };
      }
    }
    return evt;
  });

  const roomNames = attempts.filter((a) => a.channel === 'voice' && a.providerReference).map((a) => a.providerReference);
  const waRefs = attempts.filter((a) => a.channel === 'whatsapp' && a.providerReference).map((a) => a.providerReference);

  let callMap = {};
  if (roomNames.length > 0) {
    const callLogs = await CallLog.find({ room_name: { $in: roomNames } })
      .select('room_name call_status status call_duration_seconds call_outcome outcome_details call_summary hangup_reason phone_number answered created_at transcriptions')
      .lean();
    for (const c of callLogs) {
      const messages = (c.transcriptions?.items || [])
        .filter((item) => item.type === 'message')
        .map((item) => ({
          role: item.role,
          text: Array.isArray(item.content) ? item.content.join(' ') : String(item.content || ''),
        }));

      callMap[c.room_name] = {
        callStatus: c.call_status || c.status || 'unknown',
        durationSeconds: c.call_duration_seconds || 0,
        outcome: c.call_outcome || '',
        outcomeDetails: c.outcome_details || '',
        summary: c.call_summary || '',
        hangupReason: c.hangup_reason || '',
        phoneNumber: c.phone_number || '',
        answered: Boolean(c.answered),
        transcripts: messages,
      };
    }
  }

  let waMap = {};
  if (waRefs.length > 0) {
    const validObjectIds = waRefs.filter((id) => mongoose.isValidObjectId(id));
    const waMessages = await WhatsAppMessage.find({
      $or: [{ providerMessageId: { $in: waRefs } }, { _id: { $in: validObjectIds } }],
    }).select('_id providerMessageId status text templateName error createdAt').lean();
    for (const w of waMessages) {
      if (w.providerMessageId) waMap[w.providerMessageId] = w;
      waMap[String(w._id)] = w;
    }
  }

  const enrichedAttempts = attempts.map((att) => {
    let extra = {};
    if (att.channel === 'voice' && att.providerReference && callMap[att.providerReference]) {
      extra.call = callMap[att.providerReference];
    }
    const waMsg = att.channel === 'whatsapp' && att.providerReference ? waMap[att.providerReference] : null;
    if (waMsg) {
      extra.whatsapp = {
        status: waMsg.status,
        text: waMsg.text,
        templateName: waMsg.templateName,
        error: waMsg.error || '',
      };
    }
    // "sent" only means the message was handed to WhatsApp. If WhatsApp later rejected it, show that instead.
    const whatsappFailed = att.channel === 'whatsapp' && waMsg && waMsg.status === 'failed' && !['delivered', 'read'].includes(att.status);
    const effectiveStatus = (att.channel === 'whatsapp' && waMsg && ['delivered', 'read'].includes(waMsg.status))
      ? waMsg.status
      : whatsappFailed ? 'failed' : att.status;
    return {
      ...att,
      status: effectiveStatus,
      ...(whatsappFailed && !att.error && waMsg.error ? { error: waMsg.error } : {}),
      ...extra,
    };
  });

  res.json({ success: true, data: { operation: serialize({ ...operation.toObject(), execution, executionSummary: executions.length ? summarizeExecutions(executions) : null }), execution, executions, events, attempts: enrichedAttempts } });
};
