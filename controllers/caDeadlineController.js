import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaDeadline from '../models/CaDeadline.js';
import CaEngagement from '../models/CaEngagement.js';
import CaComplianceRule from '../models/CaComplianceRule.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import {
  DEADLINE_FILTER_STATUSES,
  DEADLINE_STATUS_LABELS,
  effectiveDeadlineStatus,
  generateDeadlines,
  normalizeDeadlineStatus,
} from '../services/caDeadlines.js';
import { parseFinancialYear } from '../services/caCompliance.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const serialize = (row) => ({
  _id: row._id,
  client: row.client,
  engagement: row.engagement || null,
  rule: row.rule,
  ruleName: row.ruleName,
  service: row.service,
  frequency: row.frequency,
  financialYear: row.financialYear,
  periodKey: row.periodKey,
  periodLabel: row.periodLabel,
  dueAt: row.dueAt,
  status: row.status,
  effectiveStatus: effectiveDeadlineStatus(row),
  statusLabel: DEADLINE_STATUS_LABELS[effectiveDeadlineStatus(row)] || row.status,
  assignedTo: row.assignedTo || null,
  completedAt: row.completedAt || null,
  notes: row.notes || '',
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const findClient = async (req) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...req.caClientScope });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  return row;
};

export const generateClientDeadlines = async (req, res) => {
  const client = await findClient(req);
  const financialYear = String(req.body?.financialYear || '').trim();
  if (!parseFinancialYear(financialYear)) throw new ErrorHandler(400, 'Use a financial year like 2025-26.');

  const requested = Array.isArray(req.body?.ruleIds)
    ? req.body.ruleIds.map(String).filter((id) => mongoose.isValidObjectId(id))
    : [];
  if (req.body?.ruleIds && !requested.length) throw new ErrorHandler(400, 'Choose at least one rule.');

  const filter = { owner: req.caOwner, active: true };
  if (requested.length) filter._id = { $in: requested };
  const rules = await CaComplianceRule.find(filter).lean();

  const engagements = await CaEngagement.find({ owner: req.caOwner, client: client._id, archivedAt: null }).lean();
  // An explicit list is the firm assigning a rule to this client; without one,
  // rules reach the client through matching services.
  const applicable = requested.length ? rules : rules.filter((rule) => engagements.some(
    (engagement) => String(engagement.service || '').trim().toLowerCase() === String(rule.service || '').trim().toLowerCase(),
  ) || [client.serviceType, ...(client.services || [])].some(
    (service) => String(service || '').trim().toLowerCase() === String(rule.service || '').trim().toLowerCase(),
  ));

  if (!applicable.length) {
    return res.json({ success: true, data: { created: 0, skipped: 0, total: 0, rules: [], deadlines: [] } });
  }

  const result = await generateDeadlines({
    owner: req.caOwner,
    client,
    engagements,
    rules: applicable,
    financialYear,
    actorId: req.user?._id || null,
  });

  await auditCa(req, 'deadline.generate', 'client', client._id, {
    financialYear,
    rules: applicable.length,
    created: result.created,
    skipped: result.skipped,
  });

  const deadlines = await CaDeadline.find({ owner: req.caOwner, client: client._id, financialYear }).sort({ dueAt: 1 }).lean();
  res.status(result.created ? 201 : 200).json({
    success: true,
    data: { ...result, rules: applicable.map((rule) => rule.name), deadlines: deadlines.map(serialize) },
  });
};

export const listClientDeadlines = async (req, res) => {
  const client = await findClient(req);
  const filter = { owner: req.caOwner, client: client._id };
  const financialYear = String(req.query.financialYear || '').trim();
  if (financialYear) filter.financialYear = financialYear;
  const status = String(req.query.status || '').trim();
  if (status) {
    if (!DEADLINE_FILTER_STATUSES.includes(status)) throw new ErrorHandler(400, `Unknown status: ${status}`);
    if (status === 'overdue') filter.dueAt = { $lt: new Date() };
    else filter.status = status;
  }

  const deadlines = await CaDeadline.find(filter).sort({ dueAt: 1 }).limit(500).lean();
  const years = await CaDeadline.distinct('financialYear', { owner: req.caOwner, client: client._id });
  res.json({ success: true, data: { deadlines: deadlines.map(serialize), financialYears: years.sort().reverse() } });
};

// One list behind both the calendar and the list view: staff, client, service,
// status, year and date-range filters, with counts so overdue work stands out.
export const listDeadlines = async (req, res) => {
  const filter = { owner: req.caOwner };
  if (req.caScopedClientIds) filter.client = { $in: req.caScopedClientIds };

  if (req.caRole === 'employee') {
    const owned = await CaClient.find({ owner: req.caOwner, ...req.caClientScope }).select('_id').limit(2000).lean();
    filter.$or = [{ assignedTo: req.user?._id }, { client: { $in: owned.map((row) => row._id) } }];
  }

  const status = String(req.query.status || '').trim();
  if (status) {
    if (!DEADLINE_FILTER_STATUSES.includes(status)) throw new ErrorHandler(400, `Unknown status: ${status}`);
    if (status === 'overdue') filter.dueAt = { $lt: new Date() };
    else filter.status = status;
  }
  if (req.query.client) filter.client = validId(req.query.client);
  if (req.query.assignee) filter.assignedTo = req.query.assignee === 'unassigned' ? null : validId(req.query.assignee);
  const service = String(req.query.service || '').trim();
  if (service) filter.service = service.slice(0, 80);
  const financialYear = String(req.query.financialYear || '').trim();
  if (financialYear) filter.financialYear = financialYear.slice(0, 9);

  const from = req.query.from ? new Date(String(req.query.from)) : null;
  const to = req.query.to ? new Date(String(req.query.to)) : null;
  if (from && Number.isNaN(from.getTime())) throw new ErrorHandler(400, 'The from date is not a date.');
  if (to && Number.isNaN(to.getTime())) throw new ErrorHandler(400, 'The to date is not a date.');
  if (from || to) {
    filter.dueAt = { ...(filter.dueAt || {}), ...(from ? { $gte: from } : {}), ...(to ? { $lte: new Date(to.getTime() + 86_399_999) } : {}) };
  }

  const all = await CaDeadline.find(filter)
    .populate('client', 'name')
    .populate('assignedTo', 'name email')
    .sort({ dueAt: 1 })
    .limit(1000)
    .lean();

  const counts = { overdue: 0, upcoming: 0, in_progress: 0, awaiting_client: 0, ready_for_review: 0, completed: 0 };
  for (const row of all) {
    const statusKey = effectiveDeadlineStatus(row);
    counts[statusKey] = (counts[statusKey] || 0) + 1;
  }

  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 300));
  res.json({
    success: true,
    data: {
      deadlines: all.slice(0, limit).map((row) => ({
        ...serialize(row),
        clientName: row.client?.name || 'Unknown client',
        assigneeName: row.assignedTo?.name || null,
      })),
      total: all.length,
      counts,
    },
  });
};

export const updateDeadline = async (req, res) => {
  const row = await CaDeadline.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) });
  if (!row) throw new ErrorHandler(404, 'Deadline not found');
  if (req.caRole === 'employee' && String(row.assignedTo || '') !== String(req.user?._id || '')) {
    throw new ErrorHandler(403, 'Only the person this deadline is assigned to can update it');
  }

  if (req.body?.status !== undefined) {
    const status = normalizeDeadlineStatus(req.body.status);
    if (!status) throw new ErrorHandler(400, `Unknown status: ${req.body.status}`);
    row.status = status;
    row.completedAt = status === 'completed' ? (row.completedAt || new Date()) : null;
  }
  if (req.body?.notes !== undefined) row.notes = String(req.body.notes || '').slice(0, 500);
  if (req.body?.assignedTo !== undefined && req.caRole !== 'employee') {
    const assignee = req.body.assignedTo ? validId(req.body.assignedTo) : null;
    row.assignedTo = assignee;
  }
  await row.save();

  await auditCa(req, 'deadline.update', 'deadline', row._id, { rule: row.ruleName, status: row.status });
  res.json({ success: true, data: serialize(row) });
};
