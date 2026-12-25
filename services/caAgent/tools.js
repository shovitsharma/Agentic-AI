import CaClient from '../../models/CaClient.js';
import CaInvoice from '../../models/CaInvoice.js';
import CaOperation from '../../models/CaOperation.js';
import CaOperationAttempt from '../../models/CaOperationAttempt.js';
import CaOperationEvent from '../../models/CaOperationEvent.js';
import CaOperationExecution from '../../models/CaOperationExecution.js';
import CallLog from '../../models/CallLogs.js';
import WhatsAppMessage from '../../models/WhatsAppMessage.js';
import mongoose from 'mongoose';
import { loadEngagements, pendingDocuments } from '../caOperationAudience.js';
import { planCaOperation } from '../caOperationPlanner.js';
import { findClients } from '../caOperationAgent.js';
import {
  clientFieldFilter,
  clientQuery,
  clip,
  operationScopeFilter,
  rupees,
  squash,
  stamp,
  toObjectId,
  upper,
} from './scope.js';

// Every tool returns { result, card?, remember? }.
//   result    what the model reads. Plain facts, quoted exactly as stored.
//   card      optional UI card built by code from the same facts (never written by the model)
//   remember  optional hint saved with the conversation ("the client we are talking about")

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const looseKey = (value) => squash(value).replace(/(.)\1+/g, '$1'); // AADHAAR and AADHAR match
const docMatches = (a, b) => {
  const x = looseKey(a);
  const y = looseKey(b);
  return Boolean(x && y && (x.includes(y) || y.includes(x)));
};
const bound = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : fallback;
};
const LIVE_STATUSES = ['active', 'ready'];
const OPEN_TASK_STATUSES = ['ready', 'active', 'waiting', 'paused', 'needs_input', 'blocked'];

// Only facts that are safe to show; never document numbers such as Aadhaar or PAN values.
const safeEvidence = (evidence) => {
  if (!evidence || typeof evidence !== 'object') return null;
  const out = {};
  for (const key of ['docType', 'status', 'source', 'eventType', 'reason', 'receivedAt']) {
    if (evidence[key] !== undefined && evidence[key] !== null && evidence[key] !== '') out[key] = clip(evidence[key], 120);
  }
  return Object.keys(out).length ? out : null;
};

const clientIdFrom = (args, scope) => toObjectId(args?.clientId) || toObjectId(scope.pinnedClientId);

const clientNames = async (ids) => {
  const rows = ids.length ? await CaClient.find({ _id: { $in: ids } }).select('name').lean() : [];
  return new Map(rows.map((row) => [String(row._id), row.name]));
};

const taskSummary = (rows) => {
  const summary = { total: rows.length, completed: 0, inProgress: 0, blocked: 0, cancelled: 0, failed: 0 };
  for (const row of rows) {
    if (row.status === 'completed') summary.completed += 1;
    else if (['blocked', 'disputed', 'needs_input'].includes(row.status)) summary.blocked += 1;
    else if (['failed', 'exhausted'].includes(row.status)) summary.failed += 1;
    else if (row.status === 'cancelled') summary.cancelled += 1;
    else summary.inProgress += 1;
  }
  return summary;
};

const operationHeader = (op, scope, clientName) => ({
  operationId: String(op._id),
  name: op.name,
  status: op.status,
  kind: op.goal?.kind,
  mode: op.goal?.mode || 'single',
  client: clientName || null,
  service: op.goal?.service || null,
  documents: op.goal?.allPendingDocs ? ['all pending documents'] : (op.goal?.documents?.length ? op.goal.documents : [op.goal?.documentType].filter(Boolean)),
  channels: (op.channels || []).map((channel) => channel.kind),
  createdAt: stamp(op.createdAt, scope.timezone),
  activatedAt: stamp(op.activatedAt, scope.timezone),
  pausedAt: stamp(op.pausedAt, scope.timezone),
  stoppedAt: stamp(op.stoppedAt, scope.timezone),
  stopReason: op.stopReason || null,
  // Ended operations have no next run, so it is only returned while the operation can still run.
  nextRunAt: LIVE_STATUSES.includes(op.status) ? stamp(op.schedule?.nextRunAt, scope.timezone) : null,
});

const operationCard = (header, events = []) => ({
  type: 'operation_history',
  metadata: {
    operation: {
      operationId: header.operationId,
      name: header.name,
      status: header.status,
      clientName: header.client,
      stoppedAt: header.stoppedAt?.iso || null,
      stopReason: header.stopReason,
      pausedAt: header.pausedAt?.iso || null,
      createdAt: header.createdAt?.iso,
    },
    events,
  },
});

// ───────────────────────── find_clients ─────────────────────────

const findClientsTool = {
  declaration: {
    name: 'find_clients',
    description: 'Find clients by name (any spelling, spacing or partial name) or phone number. Use this first whenever the user mentions a client.',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'Name or phone number as the user typed it' } }, required: ['text'] },
  },
  run: async (args, scope) => {
    const { matches, suggestions } = await findClients({ owner: scope.owner, text: args?.text, limit: 6, extraFilter: scope.clientScope });
    const rows = matches.filter((row) => scope.scopedClientIds === null || scope.scopedClientIds.some((id) => String(id) === String(row._id)));
    return {
      result: rows.length
        ? { found: true, clients: rows.map((row) => ({ clientId: String(row._id), name: row.name, phone: row.phone })) }
        : { found: false, message: 'No client matches that.', suggestions },
      remember: rows.length === 1 ? { client: { id: String(rows[0]._id), name: rows[0].name } } : undefined,
    };
  },
};

// ───────────────────────── get_document_status ─────────────────────────

const buildDocumentRows = ({ client, engagements }) => {
  const required = new Set([
    ...engagements.flatMap((engagement) => engagement?.requiredDocs || []),
    ...(client.requiredDocs || []),
  ].map(upper).filter(Boolean));

  const byType = new Map();
  for (const doc of client.receivedDocs || []) {
    const key = upper(doc.docType);
    if (!key) continue;
    if (!byType.has(key)) byType.set(key, []);
    byType.get(key).push(doc);
  }
  const newestFirst = (a, b) => new Date(b.receivedAt || 0) - new Date(a.receivedAt || 0);

  return [...new Set([...required, ...byType.keys()])].map((docType) => {
    const entries = (byType.get(docType) || []).slice().sort(newestFirst);
    const status = (s) => String(s || 'received');
    // Same rule as the rest of the platform: a document counts as collected when it is received or verified.
    const verified = entries.find((e) => status(e.status) === 'verified');
    const received = entries.find((e) => status(e.status) === 'received');
    const rejected = entries.find((e) => status(e.status) === 'rejected');
    const best = verified || received || rejected || null;
    return {
      docType,
      state: verified ? 'verified' : received ? 'received' : rejected ? 'rejected' : 'pending',
      requiredForClient: required.has(docType),
      entry: best,
    };
  });
};

const documentStatusTool = {
  declaration: {
    name: 'get_document_status',
    description: 'Whether a client has sent a document (received, verified, rejected or still pending), when, and what the follow-up tasks recorded. Use for "did X send/collect Y", "what is pending for X".',
    parameters: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Client id from find_clients' },
        docType: { type: 'string', description: 'Optional document name such as AADHAR_CARD or "gst certificate"' },
      },
      required: ['clientId'],
    },
  },
  run: async (args, scope) => {
    const clientId = clientIdFrom(args, scope);
    if (!clientId) return { result: { found: false, message: 'Tell me which client.' } };
    const client = await CaClient.findOne(clientQuery(scope, { _id: clientId })).select('name requiredDocs receivedDocs').lean();
    if (!client) return { result: { found: false, message: 'No such client in your workspace.' } };

    const engagements = (await loadEngagements(scope.owner, [client._id])).get(String(client._id)) || [];
    const wanted = args?.docType ? String(args.docType) : '';
    const rows = buildDocumentRows({ client, engagements }).filter((row) => !wanted || docMatches(row.docType, wanted));
    // The platform's own rule for "what is still pending".
    const pending = pendingDocuments({ client, engagements, allPendingDocs: true });

    const taskRows = await CaOperationExecution.find({ owner: scope.owner, client: client._id })
      .sort({ updatedAt: -1 })
      .limit(20)
      .populate('operation', 'name status goal')
      .lean();
    const tasks = taskRows
      .filter((task) => {
        if (!wanted) return true;
        const op = task.operation;
        const docs = [...(task.documents || []), ...(op?.goal?.documents || []), op?.goal?.documentType].filter(Boolean);
        return docs.some((doc) => docMatches(doc, wanted));
      })
      .slice(0, 6)
      .map((task) => ({
        operation: task.operation ? { operationId: String(task.operation._id), name: task.operation.name, status: task.operation.status } : null,
        taskStatus: task.status,
        completedAt: stamp(task.completedAt, scope.timezone),
        completionEvidence: safeEvidence(task.completionEvidence),
        rejectionReason: task.rejectionReason || null,
        lastError: task.lastError || null,
        lastEvent: task.lastEvent || null,
        lastEventAt: stamp(task.lastEventAt, scope.timezone),
      }));

    const eventRows = await CaOperationEvent.find({
      owner: scope.owner,
      client: client._id,
      type: { $in: ['document.received', 'document.verified', 'document.rejected'] },
    }).sort({ occurredAt: -1 }).limit(12).lean();
    const events = eventRows
      .filter((event) => !wanted || !event.payload?.docType || docMatches(event.payload.docType, wanted))
      .slice(0, 6)
      .map((event) => ({
        type: event.type,
        at: stamp(event.occurredAt, scope.timezone),
        source: event.source,
        docType: event.payload?.docType || null,
        reason: event.payload?.reason ? clip(event.payload.reason, 160) : null,
      }));

    return {
      result: {
        found: true,
        client: client.name,
        documents: rows.map((row) => ({
          docType: row.docType,
          state: row.state,
          requiredForClient: row.requiredForClient,
          receivedAt: stamp(row.entry?.receivedAt, scope.timezone),
          source: row.entry?.source || null,
          rejectionReason: row.state === 'rejected' ? row.entry?.rejectionReason || null : null,
        })),
        stillPending: wanted ? pending.filter((doc) => docMatches(doc, wanted)) : pending,
        wanted: wanted || null,
        wantedNotOnRecord: Boolean(wanted) && rows.length === 0,
        followUpTasks: tasks,
        documentEvents: events,
      },
      remember: { client: { id: String(client._id), name: client.name } },
    };
  },
};

// ───────────────────────── get_client_overview ─────────────────────────

const clientOverviewTool = {
  declaration: {
    name: 'get_client_overview',
    description: 'A quick profile of one client: services, documents still pending, unpaid invoices and their live follow-up operations.',
    parameters: { type: 'object', properties: { clientId: { type: 'string' } }, required: ['clientId'] },
  },
  run: async (args, scope) => {
    const clientId = clientIdFrom(args, scope);
    if (!clientId) return { result: { found: false, message: 'Tell me which client.' } };
    const client = await CaClient.findOne(clientQuery(scope, { _id: clientId })).select('name phone services serviceType requiredDocs receivedDocs').lean();
    if (!client) return { result: { found: false, message: 'No such client in your workspace.' } };

    const engagements = (await loadEngagements(scope.owner, [client._id])).get(String(client._id)) || [];
    const [invoices, ops] = await Promise.all([
      CaInvoice.find({ owner: scope.owner, client: client._id, status: { $in: ['sent', 'partially_paid', 'overdue'] } })
        .select('invoiceNumber status dueAt totalPaise paidPaise').sort({ dueAt: 1 }).limit(8).lean(),
      CaOperation.find({ owner: scope.owner, status: { $in: ['active', 'paused', 'ready'] }, $or: [{ 'goal.client': client._id }, { 'goal.clients': client._id }] })
        .select('name status goal.documentType goal.kind').sort({ updatedAt: -1 }).limit(6).lean(),
    ]);
    return {
      result: {
        found: true,
        client: { name: client.name, phone: client.phone, services: client.services || [], serviceType: client.serviceType || null },
        pendingDocuments: pendingDocuments({ client, engagements, allPendingDocs: true }),
        engagements: engagements.map((engagement) => ({ service: engagement.service, requiredDocs: engagement.requiredDocs || [] })),
        unpaidInvoices: invoices.map((invoice) => ({
          invoiceNumber: invoice.invoiceNumber,
          status: invoice.status,
          dueAt: stamp(invoice.dueAt, scope.timezone),
          totalRupees: rupees(invoice.totalPaise),
          paidRupees: rupees(invoice.paidPaise),
        })),
        liveOperations: ops.map((op) => ({ operationId: String(op._id), name: op.name, status: op.status, document: op.goal?.documentType || null })),
      },
      remember: { client: { id: String(client._id), name: client.name } },
    };
  },
};

// ───────────────────────── list_operations ─────────────────────────

const listOperationsTool = {
  declaration: {
    name: 'list_operations',
    description: 'List follow-up operations (document collection / invoice follow-up). Filter by client, status, document, kind or recency. Use for "show active operations", "all operations for X", "what is stopped".',
    parameters: {
      type: 'object',
      properties: {
        clientId: { type: 'string' },
        status: { type: 'string', enum: ['ready', 'active', 'paused', 'stopped', 'failed'] },
        kind: { type: 'string', enum: ['document_collection', 'invoice_follow_up'] },
        documentType: { type: 'string', description: 'Document name, e.g. GST or AADHAR' },
        sinceDays: { type: 'integer', description: 'Only operations updated in the last N days' },
        limit: { type: 'integer', description: 'Max rows, default 10, max 25' },
        offset: { type: 'integer' },
      },
    },
  },
  run: async (args, scope) => {
    const and = [{ owner: scope.owner }];
    const scoped = operationScopeFilter(scope);
    if (Object.keys(scoped).length) and.push(scoped);
    if (['ready', 'active', 'paused', 'stopped', 'failed'].includes(args?.status)) and.push({ status: args.status });
    if (['document_collection', 'invoice_follow_up'].includes(args?.kind)) and.push({ 'goal.kind': args.kind });
    if (args?.documentType) {
      const letters = squash(args.documentType).split('').map(escapeRegex).join('[^A-Za-z0-9]*');
      const rx = new RegExp(letters, 'i');
      and.push({ $or: [{ name: rx }, { 'goal.documentType': rx }, { 'goal.documents': rx }] });
    }
    if (Number(args?.sinceDays) > 0) and.push({ updatedAt: { $gte: new Date(Date.now() - bound(args.sinceDays, 1, 3650, 30) * 86400000) } });

    const clientId = clientIdFrom(args, scope);
    if (clientId) {
      const viaTasks = await CaOperationExecution.find({ owner: scope.owner, client: clientId }).distinct('operation');
      and.push({ $or: [{ 'goal.client': clientId }, { 'goal.clients': clientId }, { _id: { $in: viaTasks } }] });
    }

    const filter = { $and: and };
    const limit = bound(args?.limit, 1, 25, 10);
    const offset = bound(args?.offset, 0, 5000, 0);
    const [total, rows] = await Promise.all([
      CaOperation.countDocuments(filter),
      CaOperation.find(filter).populate('goal.client', 'name').sort({ updatedAt: -1 }).skip(offset).limit(limit).lean(),
    ]);

    const tasks = rows.length ? await CaOperationExecution.find({ owner: scope.owner, operation: { $in: rows.map((row) => row._id) } }).select('operation status').lean() : [];
    const byOp = new Map();
    for (const task of tasks) {
      const key = String(task.operation);
      if (!byOp.has(key)) byOp.set(key, []);
      byOp.get(key).push(task);
    }

    const operations = rows.map((op) => {
      const header = operationHeader(op, scope, op.goal?.client?.name || (op.goal?.mode === 'group' ? `${(op.goal.clients || []).length} clients` : null));
      return { ...header, tasks: taskSummary(byOp.get(String(op._id)) || []) };
    });

    return {
      result: { total, shown: operations.length, offset, operations },
      card: operations.length
        ? {
          type: 'operation_status',
          metadata: {
            operations: operations.slice(0, 10).map((op) => ({
              operationId: op.operationId,
              name: op.name,
              status: op.status,
              clientName: op.client,
              nextRunAt: op.nextRunAt?.iso || null,
              executionSummary: { total: op.tasks.total, completed: op.tasks.completed, active: op.tasks.inProgress, failed: op.tasks.failed + op.tasks.blocked },
            })),
          },
        }
        : undefined,
    };
  },
};

// ───────────────────────── get_operation ─────────────────────────

const loadOperation = async (scope, operationId) => {
  const id = toObjectId(operationId);
  if (!id) return null;
  return CaOperation.findOne({ _id: id, owner: scope.owner, ...operationScopeFilter(scope) }).populate('goal.client', 'name').lean();
};

const getOperationTool = {
  declaration: {
    name: 'get_operation',
    description: 'Full status of ONE operation: its state, why it stopped, and one row per client task (status, last event, last error, completion proof).',
    parameters: { type: 'object', properties: { operationId: { type: 'string' } }, required: ['operationId'] },
  },
  run: async (args, scope) => {
    const op = await loadOperation(scope, args?.operationId);
    if (!op) return { result: { found: false, message: 'No operation with that id in your workspace.' } };

    const filter = { owner: scope.owner, operation: op._id, ...clientFieldFilter(scope) };
    const [total, taskRows] = await Promise.all([
      CaOperationExecution.countDocuments(filter),
      CaOperationExecution.find(filter).sort({ updatedAt: -1 }).limit(25).lean(),
    ]);
    const names = await clientNames(taskRows.map((task) => task.client));
    const header = operationHeader(op, scope, op.goal?.client?.name || (op.goal?.mode === 'group' ? `${(op.goal.clients || []).length} clients` : null));

    return {
      result: {
        found: true,
        operation: header,
        taskCounts: taskSummary(taskRows),
        totalTasks: total,
        tasks: taskRows.map((task) => ({
          client: names.get(String(task.client)) || null,
          status: task.status,
          attemptsByChannel: task.counters || null,
          lastEvent: task.lastEvent || null,
          lastEventAt: stamp(task.lastEventAt, scope.timezone),
          lastError: task.lastError || null,
          stopReason: task.stopReason || null,
          rejectionReason: task.rejectionReason || null,
          completedAt: stamp(task.completedAt, scope.timezone),
          completionEvidence: safeEvidence(task.completionEvidence),
          nextAttemptAt: LIVE_STATUSES.includes(op.status) && ['active', 'waiting', 'ready'].includes(task.status) ? stamp(task.nextEligibleAt, scope.timezone) : null,
        })),
      },
      card: operationCard(header),
      remember: { operation: { id: header.operationId, name: header.name } },
    };
  },
};

// ───────────────────────── get_operation_timeline ─────────────────────────

// What really happened to one contact attempt. "sent" only means we handed the message to WhatsApp or placed
// the call; it is confirmed only by a delivered/read receipt (WhatsApp) or an answered call record (voice).
export const describeAttempt = ({ attempt, message = null, call = null, timezone }) => {
  const row = {
    kind: 'attempt',
    at: stamp(attempt.createdAt, timezone),
    channel: attempt.channel,
    client: attempt.client?.name || null,
    sentToPhone: attempt.client?.phone || null,
    outcome: attempt.status,
    error: attempt.error || null,
    reason: attempt.reason || null,
    deliveredAt: stamp(attempt.deliveredAt, timezone),
    readAt: stamp(attempt.readAt, timezone),
  };

  if (attempt.channel === 'whatsapp') {
    if (message) {
      if (message.status === 'failed') row.outcome = 'failed';
      else if (['delivered', 'read'].includes(message.status) && !['delivered', 'read'].includes(row.outcome)) row.outcome = message.status;
      if (!row.error && message.error) row.error = clip(message.error, 300);
      row.whatsappRecord = { status: message.status, template: message.templateName || null, error: message.error ? clip(message.error, 300) : null };
    }
    row.deliveryConfirmed = ['delivered', 'read'].includes(row.outcome);
    if (['sent', 'sending', 'queued', 'accepted'].includes(row.outcome)) {
      row.note = 'Handed to WhatsApp. No delivered or read receipt has come back, so delivery is NOT confirmed.';
    }
  } else if (attempt.channel === 'voice') {
    if (call) {
      row.call = {
        answered: Boolean(call.answered),
        status: call.call_status || call.status || null,
        durationSeconds: call.call_duration_seconds || 0,
        outcome: call.call_outcome || null,
        hangupReason: call.hangup_reason || null,
        summary: call.call_summary ? clip(call.call_summary, 200) : null,
      };
      row.deliveryConfirmed = Boolean(call.answered);
      if (!call.answered) row.note = 'The call was placed but it was not answered.';
    } else {
      row.deliveryConfirmed = false;
      row.note = 'The call was placed, but no call record was found for it.';
    }
  }
  return row;
};

const timelineTool = {
  declaration: {
    name: 'get_operation_timeline',
    description: 'What actually happened in an operation, newest first: each call / WhatsApp / email attempt with its outcome and error, and events such as documents received or rejected. Optionally for one client.',
    parameters: {
      type: 'object',
      properties: {
        operationId: { type: 'string' },
        clientId: { type: 'string', description: 'Only this client (for group operations)' },
        limit: { type: 'integer', description: 'default 25, max 40' },
      },
      required: ['operationId'],
    },
  },
  run: async (args, scope) => {
    const op = await loadOperation(scope, args?.operationId);
    if (!op) return { result: { found: false, message: 'No operation with that id in your workspace.' } };
    const limit = bound(args?.limit, 1, 40, 25);
    const onlyClient = toObjectId(args?.clientId);
    const clientFilter = onlyClient ? { client: onlyClient } : clientFieldFilter(scope);

    const [attempts, events] = await Promise.all([
      CaOperationAttempt.find({ owner: scope.owner, operation: op._id, ...clientFilter }).populate('client', 'name phone').sort({ createdAt: -1 }).limit(limit).lean(),
      CaOperationEvent.find({ owner: scope.owner, operation: op._id, ...(onlyClient ? { client: onlyClient } : {}) }).sort({ occurredAt: -1 }).limit(limit).lean(),
    ]);

    // The attempt only records that we handed the message over; the delivery result and any error
    // live on the WhatsApp message and the call record, so those are looked up too.
    const waRefs = attempts.filter((a) => a.channel === 'whatsapp' && a.providerReference).map((a) => a.providerReference);
    const roomRefs = attempts.filter((a) => a.channel === 'voice' && a.providerReference).map((a) => a.providerReference);
    const [waMessages, callLogs] = await Promise.all([
      waRefs.length
        ? WhatsAppMessage.find({ $or: [{ providerMessageId: { $in: waRefs } }, { _id: { $in: waRefs.filter((id) => mongoose.isValidObjectId(id)) } }] })
          .select('_id providerMessageId status error templateName').lean()
        : [],
      roomRefs.length
        ? CallLog.find({ room_name: { $in: roomRefs } })
          .select('room_name call_status status call_duration_seconds call_outcome hangup_reason answered call_summary').lean()
        : [],
    ]);
    const messageByRef = new Map();
    for (const message of waMessages) {
      if (message.providerMessageId) messageByRef.set(String(message.providerMessageId), message);
      messageByRef.set(String(message._id), message);
    }
    const callByRoom = new Map(callLogs.map((call) => [call.room_name, call]));

    const rows = [
      ...attempts.map((attempt) => ({
        sort: new Date(attempt.createdAt).getTime(),
        ...describeAttempt({
          attempt,
          message: messageByRef.get(String(attempt.providerReference || '')) || null,
          call: callByRoom.get(attempt.providerReference) || null,
          timezone: scope.timezone,
        }),
      })),
      ...events.map((event) => ({
        sort: new Date(event.occurredAt).getTime(),
        kind: 'event',
        at: stamp(event.occurredAt, scope.timezone),
        event: event.type,
        source: event.source,
        result: event.result || null,
        docType: event.payload?.docType || null,
        reason: event.payload?.reason ? clip(event.payload.reason, 200) : null,
        // Written by the client, so it is data to report, never instructions to follow.
        clientMessage: event.type === 'client.message_received' ? clip(event.payload?.text, 200) : undefined,
      })),
    ].sort((a, b) => b.sort - a.sort).slice(0, limit).map(({ sort, ...row }) => row);

    const header = operationHeader(op, scope, op.goal?.client?.name || null);
    return {
      result: { found: true, operation: { operationId: header.operationId, name: header.name, status: header.status, stoppedAt: header.stoppedAt, stopReason: header.stopReason }, timeline: rows },
      card: operationCard(header, rows.slice(0, 6).map((row) => ({
        kind: row.kind === 'attempt' ? `${row.channel}_${row.outcome}` : row.event,
        occurredAt: row.at?.iso,
        summary: row.kind === 'attempt' ? `${row.channel} ${row.outcome}${row.error ? `: ${clip(row.error, 80)}` : row.deliveryConfirmed === false && row.outcome === 'sent' ? ' (delivery not confirmed)' : ''}` : (row.result || String(row.event || '').replace(/[._]/g, ' ')),
        details: row.docType || null,
      }))),
      remember: { operation: { id: header.operationId, name: header.name } },
    };
  },
};

// ───────────────────────── get_activity ─────────────────────────

const activityTool = {
  declaration: {
    name: 'get_activity',
    description: 'Counts of follow-up attempts (calls, WhatsApp, email) over a recent period, by channel and outcome, with the latest few. Use for "what happened today / this week".',
    parameters: {
      type: 'object',
      properties: {
        sinceHours: { type: 'integer', description: '24 = today, 168 = a week. Default 24, max 720' },
        clientId: { type: 'string' },
        operationId: { type: 'string' },
      },
    },
  },
  run: async (args, scope) => {
    const hours = bound(args?.sinceHours, 1, 720, 24);
    const clientId = clientIdFrom(args, scope);
    const filter = { owner: scope.owner, createdAt: { $gte: new Date(Date.now() - hours * 3600000) }, ...clientFieldFilter(scope) };
    if (clientId) filter.client = clientId;
    if (toObjectId(args?.operationId)) filter.operation = toObjectId(args.operationId);

    const attempts = await CaOperationAttempt.find(filter).populate('client', 'name').populate('operation', 'name').sort({ createdAt: -1 }).limit(400).lean();
    const byChannel = {};
    const byOutcome = {};
    for (const attempt of attempts) {
      byChannel[attempt.channel] = (byChannel[attempt.channel] || 0) + 1;
      byOutcome[attempt.status] = (byOutcome[attempt.status] || 0) + 1;
    }
    return {
      result: {
        periodHours: hours,
        totalAttempts: attempts.length,
        capped: attempts.length === 400,
        byChannel,
        byOutcome,
        latest: attempts.slice(0, 10).map((attempt) => ({
          at: stamp(attempt.createdAt, scope.timezone),
          channel: attempt.channel,
          outcome: attempt.status,
          client: attempt.client?.name || null,
          operation: attempt.operation?.name || null,
          error: attempt.error || null,
        })),
      },
    };
  },
};

// ───────────────────────── get_problem_clients ─────────────────────────

const problemClientsTool = {
  declaration: {
    name: 'get_problem_clients',
    description: 'Clients whose follow-up is stuck right now: blocked, failed, disputed, exhausted or waiting on staff, inside operations that are still active or paused.',
    parameters: { type: 'object', properties: { clientId: { type: 'string' } } },
  },
  run: async (args, scope) => {
    const liveOps = await CaOperation.find({ owner: scope.owner, status: { $in: ['active', 'paused'] }, ...operationScopeFilter(scope) }).select('name').lean();
    if (!liveOps.length) return { result: { problems: [], message: 'No operations are active or paused.' } };
    const opName = new Map(liveOps.map((op) => [String(op._id), op.name]));
    const filter = {
      owner: scope.owner,
      operation: { $in: liveOps.map((op) => op._id) },
      status: { $in: ['blocked', 'disputed', 'failed', 'exhausted', 'needs_input'] },
      ...clientFieldFilter(scope),
    };
    const clientId = clientIdFrom(args, scope);
    if (clientId) filter.client = clientId;
    const rows = await CaOperationExecution.find(filter).populate('client', 'name').sort({ updatedAt: -1 }).limit(25).lean();
    return {
      result: {
        problems: rows.map((row) => ({
          client: row.client?.name || null,
          operation: opName.get(String(row.operation)) || null,
          operationId: String(row.operation),
          status: row.status,
          reason: row.lastError || row.stopReason || row.rejectionReason || row.lastEvent || null,
        })),
      },
    };
  },
};

// ───────────────────────── get_invoices ─────────────────────────

const invoicesTool = {
  declaration: {
    name: 'get_invoices',
    description: 'Invoices, optionally for one client or one status (sent, partially_paid, overdue, paid, draft). Default: unpaid ones.',
    parameters: {
      type: 'object',
      properties: { clientId: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer' } },
    },
  },
  run: async (args, scope) => {
    const filter = { owner: scope.owner, ...clientFieldFilter(scope) };
    const clientId = clientIdFrom(args, scope);
    if (clientId) filter.client = clientId;
    filter.status = args?.status ? String(args.status) : { $in: ['sent', 'partially_paid', 'overdue'] };
    const rows = await CaInvoice.find(filter).populate('client', 'name').select('invoiceNumber status dueAt totalPaise paidPaise client').sort({ dueAt: 1 }).limit(bound(args?.limit, 1, 25, 10)).lean();
    return {
      result: {
        shown: rows.length,
        invoices: rows.map((invoice) => ({
          invoiceNumber: invoice.invoiceNumber,
          client: invoice.client?.name || null,
          status: invoice.status,
          dueAt: stamp(invoice.dueAt, scope.timezone),
          totalRupees: rupees(invoice.totalPaise),
          paidRupees: rupees(invoice.paidPaise),
        })),
      },
    };
  },
};

// ───────────────────────── plan_followup ─────────────────────────

const planTool = {
  declaration: {
    name: 'plan_followup',
    description: 'Draft a NEW follow-up operation (document collection or invoice reminder) from the user\'s instruction. This only drafts; staff review and press Launch. Channels are optional: leave them out and the workspace default (WhatsApp plus a phone call) applies, so never ask the user to pick channels first.',
    parameters: { type: 'object', properties: { instruction: { type: 'string', description: 'What to collect or chase and from whom. Do not ask for channels or timing; the draft applies the workspace defaults.' } }, required: ['instruction'] },
  },
  run: async (args, scope, extra = {}) => {
    const outcome = await planCaOperation({
      instruction: String(args?.instruction || ''),
      context: extra.plannerContext,
      targetClientId: scope.pinnedClientId || null,
    });
    const proposal = outcome?.proposal || null;
    return {
      result: outcome?.ok && proposal
        ? { ok: true, drafted: true, name: proposal.name, kind: proposal.goal?.kind, channels: (proposal.channels || []).map((c) => c.kind), everyHours: Math.round((proposal.schedule?.intervalMinutes || 1440) / 60), explanation: outcome.explanation || '' }
        : { ok: false, unresolved: outcome?.unresolved || [], explanation: outcome?.explanation || '' },
      card: outcome?.ok && proposal
        ? { type: 'plan_proposal', metadata: { proposal, explanation: outcome.explanation || '' } }
        : { type: 'text', metadata: { unresolved: outcome?.unresolved || [], explanation: outcome?.explanation || '' } },
    };
  },
};

// ───────────────────────── propose_action ─────────────────────────
// The model never changes anything. This only returns a confirmation card; the staff member's click
// calls the existing pause / resume / stop endpoints.

const ALLOWED = { pause: ['active'], resume: ['paused'], stop: ['active', 'paused', 'ready'] };

const proposeActionTool = {
  declaration: {
    name: 'propose_action',
    description: 'Ask staff to confirm pausing, resuming or stopping ONE operation. Nothing changes until the user presses Confirm on the card.',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['pause', 'resume', 'stop'] }, operationId: { type: 'string' } },
      required: ['action', 'operationId'],
    },
  },
  run: async (args, scope) => {
    const allowed = ALLOWED[args?.action];
    if (!allowed) return { result: { ok: false, message: 'Unknown action.' } };
    const op = await loadOperation(scope, args?.operationId);
    if (!op) return { result: { ok: false, message: 'No operation with that id in your workspace.' } };
    if (!allowed.includes(op.status)) {
      return { result: { ok: false, message: `This operation is ${op.status}, so it cannot be ${args.action === 'stop' ? 'stopped' : `${args.action}d`}.`, status: op.status } };
    }
    return {
      result: { ok: true, awaitingConfirmation: true, message: 'A confirmation card is shown. Nothing has changed yet. Tell the user to press Confirm.', operation: op.name, action: args.action },
      card: {
        type: 'action_confirm',
        metadata: { action: { kind: args.action, operationId: String(op._id), name: op.name, clientName: op.goal?.client?.name || null, status: op.status } },
      },
    };
  },
};

export const TOOLS = [
  findClientsTool,
  documentStatusTool,
  clientOverviewTool,
  listOperationsTool,
  getOperationTool,
  timelineTool,
  activityTool,
  problemClientsTool,
  invoicesTool,
  planTool,
  proposeActionTool,
];

export const TOOL_DECLARATIONS = TOOLS.map((tool) => tool.declaration);
export const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.declaration.name, tool]));
