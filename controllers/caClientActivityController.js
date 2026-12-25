import mongoose from 'mongoose';
import CaAuditLog from '../models/CaAuditLog.js';
import CaClient from '../models/CaClient.js';
import CaDeadline from '../models/CaDeadline.js';
import CaInvoice from '../models/CaInvoice.js';
import CaNotification from '../models/CaNotification.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';
import CaOperationEvent from '../models/CaOperationEvent.js';
import CaSettings from '../models/CaSettings.js';
import CallLog from '../models/CallLogs.js';
import { docLabel } from '../services/caCore.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { generateRecordingUrlFromCallLog } from '../utils/recordingUtils.js';
import { getBaseUrl } from '../utils/urlUtils.js';

const ACTION_LABELS = {
  'client.create': 'Client added',
  'client.update': 'Client details updated',
  'client.archive': 'Client archived',
  'client.restore': 'Client restored',
  'client.stage': 'Client stage changed',
  'client.spec': 'Client specification updated',
  'document.add': 'Document marked received',
  'document.status': 'Document status changed',
  'document.remove': 'Document removed',
  'document.upload': 'Document uploaded',
  'engagement.create': 'Service engagement added',
  'engagement.update': 'Service engagement updated',
  'engagement.archive': 'Service engagement closed',
  'checklist.add': 'Required document added',
  'checklist.update': 'Document request updated',
  'checklist.remove': 'Required document removed',
  'task.create': 'Task created',
  'task.update': 'Task updated',
  'task.delete': 'Task removed',
  'deadline.generate': 'Compliance deadlines generated',
  'deadline.update': 'Compliance deadline updated',
  'invoice.create': 'Invoice created',
  'invoice.update': 'Invoice updated',
  'invoice.send': 'Invoice sent',
  'call.trigger': 'Client call started',
  'call.cancel': 'Pending client call cleared',
};

const categoryFor = (action) => {
  if (action.startsWith('notification.')) return 'notifications';
  if (action.startsWith('document.') || action.startsWith('checklist.')) return 'documents';
  if (action.startsWith('engagement.')) return 'services';
  if (action.startsWith('task.')) return 'tasks';
  if (action.startsWith('deadline.')) return 'compliance';
  if (action.startsWith('invoice.')) return 'finance';
  if (action.startsWith('call.') || action.startsWith('attempt.voice')) return 'calls';
  if (action.startsWith('operation.') || action.startsWith('attempt.')) return 'operations';
  return 'client';
};

const toObjectId = (val) => (mongoose.isValidObjectId(val) ? new mongoose.Types.ObjectId(val) : val);

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return String(id);
};

const eventDetail = (action, metadata = {}, customDocTypes = []) => {
  const parts = [];
  if (metadata.docType) parts.push(docLabel(metadata.docType, customDocTypes));
  if (metadata.service) parts.push(String(metadata.service));
  if (metadata.financialYear) parts.push(`FY ${metadata.financialYear}`);
  if (metadata.status) parts.push(String(metadata.status).replaceAll('_', ' '));
  if (metadata.title) parts.push(String(metadata.title));
  if (metadata.invoiceNumber) parts.push(String(metadata.invoiceNumber));
  if (metadata.fields?.length) parts.push(`Updated ${metadata.fields.join(', ')}`);
  if (action === 'deadline.generate' && Number.isFinite(Number(metadata.created))) parts.push(`${metadata.created} added`);
  if (action === 'client.stage' && metadata.stage) parts.push(String(metadata.stage));
  return parts.join(' · ');
};

export const listClientActivity = async (req, res) => {
  const clientId = validId(req.params.id);
  const ownerObjId = toObjectId(req.caOwner);
  const clientObjId = toObjectId(clientId);
  const client = await CaClient.findOne({ _id: clientObjId, owner: ownerObjId, archivedAt: null, ...req.caClientScope }).lean();
  if (!client) throw new ErrorHandler(404, 'Client not found');

  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const offset = (page - 1) * limit;
  const category = typeof req.query.category === 'string' && req.query.category ? req.query.category : null;

  const [deadlines, invoices, operations, settings] = await Promise.all([
    CaDeadline.find({ owner: ownerObjId, client: clientObjId }).select('_id').lean(),
    CaInvoice.find({ owner: ownerObjId, client: clientObjId }).select('_id').lean(),
    CaOperation.find({ owner: ownerObjId, $or: [{ 'goal.client': clientObjId }, { 'goal.clients': clientObjId }] }).select('_id name').lean(),
    CaSettings.findOne({ owner: ownerObjId }).select('customDocTypes').lean(),
  ]);

  const receivedDocMap = new Map();
  for (const doc of client.receivedDocs || []) {
    if (doc.mediaId) receivedDocMap.set(String(doc.mediaId), doc);
    if (doc._id) receivedDocMap.set(String(doc._id), doc);
    if (doc.docType) receivedDocMap.set(String(doc.docType).toUpperCase(), doc);
  }

  const relatedDeadlineIds = deadlines.map((item) => String(item._id));
  const relatedInvoiceIds = invoices.map((item) => String(item._id));
  const opIds = operations.map((item) => toObjectId(item._id));
  const opMap = new Map(operations.map((item) => [String(item._id), item.name]));

  // 1. Base queries (all activity for this client, used for category totals)
  const auditBaseQuery = {
    owner: ownerObjId,
    $or: [
      { entity: 'client', entityId: String(clientId) },
      ...(relatedDeadlineIds.length ? [{ entity: 'deadline', entityId: { $in: relatedDeadlineIds } }] : []),
      ...(relatedInvoiceIds.length ? [{ entity: 'invoice', entityId: { $in: relatedInvoiceIds } }] : []),
    ],
  };
  const attemptBaseQuery = {
    owner: ownerObjId,
    $or: [
      { client: clientObjId },
      ...(opIds.length ? [{ operation: { $in: opIds } }] : []),
    ],
  };
  const opEventBaseQuery = {
    owner: ownerObjId,
    $or: [
      { client: clientObjId },
      ...(opIds.length ? [{ operation: { $in: opIds } }] : []),
    ],
  };
  const notifBaseQuery = {
    owner: ownerObjId,
    client: clientObjId,
  };

  // 2. Category filters, applied in the database so each page is a true slice
  const AUDIT_PREFIX_BY_CATEGORY = {
    notifications: ['notification.'],
    documents: ['document.', 'checklist.'],
    services: ['engagement.'],
    tasks: ['task.'],
    compliance: ['deadline.'],
    finance: ['invoice.'],
    calls: ['call.'],
    operations: ['operation.'],
  };
  const knownAuditPrefixes = Object.values(AUDIT_PREFIX_BY_CATEGORY).flat();
  const prefixRegex = (prefix) => `^${prefix.replace('.', '\\.')}`;

  const auditCategoryQuery = (() => {
    if (!category) return auditBaseQuery;
    if (category === 'client') {
      return { $and: [auditBaseQuery, { $nor: knownAuditPrefixes.map((prefix) => ({ action: { $regex: prefixRegex(prefix) } })) }] };
    }
    const prefixes = AUDIT_PREFIX_BY_CATEGORY[category];
    if (!prefixes) return { _id: { $exists: false } };
    return { $and: [auditBaseQuery, { $or: prefixes.map((prefix) => ({ action: { $regex: prefixRegex(prefix) } })) }] };
  })();

  const attemptCategoryQuery = !category
    ? attemptBaseQuery
    : category === 'calls'
      ? { $and: [attemptBaseQuery, { channel: 'voice' }] }
      : category === 'operations'
        ? { $and: [attemptBaseQuery, { channel: { $ne: 'voice' } }] }
        : { _id: { $exists: false } };

  const documentEventMatch = { $regexMatch: { input: '$type', regex: '^document\\.' } };
  const opEventCategoryQuery = !category
    ? opEventBaseQuery
    : category === 'documents'
      ? { $and: [opEventBaseQuery, { $expr: documentEventMatch }] }
      : category === 'operations'
        ? { $and: [opEventBaseQuery, { $expr: { $not: [documentEventMatch] } }] }
        : { _id: { $exists: false } };

  const notifCategoryQuery = !category
    ? notifBaseQuery
    : category === 'notifications'
      ? notifBaseQuery
      : { _id: { $exists: false } };

  // 3. Category totals across the whole history (not just this page)
  const [auditCountRows, attemptCountRows, opEventCountRows, notifCount] = await Promise.all([
    CaAuditLog.aggregate([{ $match: auditBaseQuery }, { $group: { _id: '$action', count: { $sum: 1 } } }]),
    CaOperationAttempt.aggregate([{ $match: attemptBaseQuery }, { $group: { _id: '$channel', count: { $sum: 1 } } }]),
    CaOperationEvent.aggregate([
      { $match: opEventBaseQuery },
      { $group: { _id: { $cond: [documentEventMatch, 'documents', 'operations'] }, count: { $sum: 1 } } },
    ]),
    CaNotification.countDocuments(notifBaseQuery),
  ]);

  const counts = {};
  auditCountRows.forEach((row) => {
    const key = categoryFor(row._id);
    counts[key] = (counts[key] || 0) + row.count;
  });
  attemptCountRows.forEach((row) => {
    const key = row._id === 'voice' ? 'calls' : 'operations';
    counts[key] = (counts[key] || 0) + row.count;
  });
  opEventCountRows.forEach((row) => {
    counts[row._id] = (counts[row._id] || 0) + row.count;
  });
  if (notifCount > 0) {
    counts.notifications = notifCount;
  }
  const total = Object.values(counts).reduce((sum, value) => sum + value, 0);

  // 4. Fetch only enough rows to build the requested page across all sources
  const fetchLimit = Math.min(5000, offset + limit + 1);
  const [auditRows, attempts, opEvents, notifications] = await Promise.all([
    CaAuditLog.find(auditCategoryQuery).sort({ at: -1, _id: -1 }).limit(fetchLimit).lean(),
    CaOperationAttempt.find(attemptCategoryQuery).sort({ createdAt: -1 }).limit(fetchLimit).lean(),
    CaOperationEvent.find(opEventCategoryQuery).sort({ occurredAt: -1 }).limit(fetchLimit).lean(),
    CaNotification.find(notifCategoryQuery).sort({ createdAt: -1 }).limit(fetchLimit).lean(),
  ]);

  // 5. Fetch call logs for voice attempts
  const roomNames = attempts.filter((a) => a.channel === 'voice' && a.providerReference).map((a) => a.providerReference);
  const callLogs = roomNames.length
    ? await CallLog.find({ room_name: { $in: roomNames } })
        .select('room_name call_status status call_duration_seconds call_outcome outcome_details call_summary hangup_reason phone_number answered created_at transcriptions recording_filename recording_gcs_path campaign_name agent_id called_from call_type')
        .lean()
    : [];

  const callMap = new Map(callLogs.map((c) => [c.room_name, c]));
  const activityBaseUrl = getBaseUrl(req);
  const activityUserId = req.user?._id?.toString() || req.caOwner?.toString() || '';

  // 3. Transform attempts (voice calls, WhatsApp, email)
  const attemptEvents = await Promise.all(attempts.map(async (att) => {
    const isVoice = att.channel === 'voice';
    const isWa = att.channel === 'whatsapp';
    const call = isVoice && att.providerReference ? callMap.get(att.providerReference) : null;
    const opName = opMap.get(String(att.operation)) || 'Follow-up operation';

    let callData = null;
    if (call) {
      const messages = (call.transcriptions?.items || [])
        .filter((item) => item.type === 'message')
        .map((item) => ({
          role: item.role,
          text: Array.isArray(item.content) ? item.content.join(' ') : String(item.content || ''),
        }));

      const recording = await generateRecordingUrlFromCallLog(call, activityBaseUrl, activityUserId);

      callData = {
        callStatus: call.call_status || call.status || (att.status === 'failed' ? 'failed' : 'unknown'),
        durationSeconds: call.call_duration_seconds || 0,
        outcome: call.call_outcome || '',
        outcomeDetails: call.outcome_details || '',
        summary: call.call_summary || '',
        hangupReason: call.hangup_reason || '',
        phoneNumber: call.phone_number || client.phone,
        answered: Boolean(call.answered),
        transcripts: messages,
        recordingUrl: recording?.recording_url || '',
        recordingFilename: recording?.filename || '',
      };
    } else if (isVoice) {
      callData = {
        callStatus: att.status === 'failed' ? 'failed' : att.status === 'sent' ? 'sent' : 'scheduled',
        durationSeconds: 0,
        outcome: '',
        summary: '',
        hangupReason: att.error || att.reason || '',
        phoneNumber: client.phone,
        answered: false,
        transcripts: [],
      };
    }

    const title = isVoice
      ? (callData?.callStatus === 'completed'
          ? `Outbound Voice Call (${callData.durationSeconds}s)`
          : callData?.callStatus === 'missed'
          ? 'Outbound Voice Call (Missed)'
          : callData?.callStatus === 'failed'
          ? 'Outbound Voice Call (Failed)'
          : 'Outbound Voice Call Placed')
      : isWa
      ? (att.status === 'read'
          ? 'WhatsApp Follow-Up Read'
          : att.status === 'delivered'
          ? 'WhatsApp Follow-Up Delivered'
          : att.status === 'skipped'
          ? 'WhatsApp Follow-Up Skipped'
          : att.status === 'failed'
          ? 'WhatsApp Follow-Up Failed'
          : 'WhatsApp Follow-Up Sent')
      : 'Email Follow-Up Sent';

    const detailParts = [];
    if (opName) detailParts.push(opName);
    if (callData?.outcome) detailParts.push(`Outcome: ${callData.outcome}`);
    if (att.reason) detailParts.push(att.reason);
    if (att.error) detailParts.push(att.error);

    return {
      _id: `att-${att._id}`,
      action: `attempt.${att.channel}`,
      category: isVoice ? 'calls' : 'operations',
      title,
      detail: detailParts.join(' · '),
      actorName: 'AI Voice Assistant',
      at: att.sentAt || att.scheduledAt || att.createdAt,
      operationName: opName,
      channel: att.channel,
      call: callData,
    };
  }));

  // 4. Transform operation lifecycle events
  const operationEvents = opEvents.map((evt) => {
    const opName = opMap.get(String(evt.operation)) || (evt.operation ? 'Follow-up operation' : '');
    const isDocEvent = Boolean(evt.type && evt.type.startsWith('document.'));
    const matchedDoc = (evt.payload?.resourceId ? receivedDocMap.get(String(evt.payload.resourceId)) : null)
      || (evt.payload?.docType ? receivedDocMap.get(String(evt.payload.docType).toUpperCase()) : null);
    const docTypeRaw = evt.payload?.docType || matchedDoc?.docType || '';
    const documentName = docTypeRaw ? docLabel(docTypeRaw, settings?.customDocTypes || []) : '';

    let actionLabel;
    if (evt.type === 'operation.activated') actionLabel = 'Follow-up operation activated';
    else if (evt.type === 'operation.paused') actionLabel = 'Follow-up operation paused';
    else if (evt.type === 'operation.resumed') actionLabel = 'Follow-up operation resumed';
    else if (evt.type === 'operation.stopped') actionLabel = 'Follow-up operation stopped';
    else if (evt.type === 'document.received') actionLabel = documentName ? `${documentName} received` : 'Document received';
    else if (evt.type === 'document.verified') actionLabel = documentName ? `${documentName} verified` : 'Document verified';
    else if (evt.type === 'document.rejected') actionLabel = documentName ? `${documentName} rejected` : 'Document rejected';
    else actionLabel = evt.type.replaceAll('.', ' ');

    const detailParts = [];
    if (isDocEvent) {
      if (documentName) detailParts.push(documentName);
      if (evt.source === 'client' || String(evt.eventKey || '').startsWith('whatsapp-media')) {
        detailParts.push('Received via WhatsApp');
      }
      if (evt.payload?.status && evt.payload.status !== 'received') {
        detailParts.push(`Status: ${evt.payload.status}`);
      }
    }
    if (opName) detailParts.push(opName);
    if (evt.payload?.reason) detailParts.push(`Reason: ${evt.payload.reason}`);

    const actorName = evt.source === 'staff'
      ? 'Staff'
      : evt.source === 'client' || String(evt.eventKey || '').startsWith('whatsapp-media')
      ? 'Client (via WhatsApp)'
      : 'Autonomous Engine';

    return {
      _id: `opevt-${evt._id}`,
      action: evt.type,
      category: isDocEvent ? 'documents' : 'operations',
      title: actionLabel,
      detail: detailParts.join(' · '),
      actorName,
      at: evt.occurredAt || evt.createdAt,
      operationName: opName,
      docType: docTypeRaw,
      documentName,
    };
  });

  // 5. Transform audit log events
  const auditEvents = auditRows.map((row) => ({
    _id: String(row._id),
    action: row.action,
    category: categoryFor(row.action),
    title: ACTION_LABELS[row.action] || 'Client activity',
    detail: eventDetail(row.action, row.metadata || {}, settings?.customDocTypes || []),
    actorName: row.actorName || 'Super Admin',
    at: row.at || row.createdAt,
    docType: row.metadata?.docType || '',
    documentName: row.metadata?.docType ? docLabel(row.metadata.docType, settings?.customDocTypes || []) : '',
  }));

  // 6. Transform notifications
  const notifEvents = notifications.map((n) => ({
    _id: `notif-${n._id}`,
    action: `notification.${n.type || 'alert'}`,
    category: 'notifications',
    title: n.message || 'Notification',
    detail: n.type ? n.type.replaceAll('.', ' ') : '',
    actorName: 'Notification',
    at: n.createdAt,
    link: n.link || '',
  }));

  // 7. Merge and sort newest first
  const allEvents = [...attemptEvents, ...operationEvents, ...auditEvents, ...notifEvents].sort(
    (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime(),
  );

  const hasMore = allEvents.length > offset + limit;
  const events = allEvents.slice(offset, offset + limit);

  res.json({
    success: true,
    data: {
      events,
      hasMore,
      total,
      counts,
      page,
      limit,
    },
  });
};
