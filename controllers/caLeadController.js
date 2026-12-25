import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaLead from '../models/CaLead.js';
import CaSettings from '../models/CaSettings.js';
import CaBranch from '../models/CaBranch.js';
import User from '../models/User.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { notifyCa } from '../services/caNotify.js';
import { buildChecklist } from '../services/caChecklist.js';
import { currentFinancialYear, normalizeEngagementInput } from '../services/caProfile.js';
import { allowedDocTypes, buildLog, resolveRequiredDocs } from '../services/caCore.js';
import { LEAD_PIPELINE_STATUSES, LEAD_SOURCES, LEAD_STATUSES, normalizeLeadInput, normalizePublicEnquiryInput } from '../services/caLeads.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const employeeFilter = (owner) => ({ $or: [{ _id: owner }, { workspaceId: owner }], deletedAt: null });

const assertEmployee = async (owner, id) => {
  if (!id) return null;
  validId(id);
  const exists = await User.exists({ _id: id, ...employeeFilter(owner) });
  if (!exists) throw new ErrorHandler(400, 'Assigned employee not found in this workspace');
  return id;
};

const leadScope = (req) => ({ ...(req.caRole === 'employee' && !req.caPermissions?.includes('leads.read_all') ? { assignedEmployeeId: req.user._id } : {}), ...req.caBranchScope });

const findLeadRow = async (req) => {
  const row = await CaLead.findOne({
    _id: validId(req.params.id),
    owner: req.caOwner,
    archivedAt: null,
    ...leadScope(req),
  });
  if (!row) throw new ErrorHandler(404, 'Lead not found');
  return row;
};

const serializeLead = (lead) => {
  const row = typeof lead?.toObject === 'function' ? lead.toObject() : { ...lead };
  return {
    _id: row._id,
    name: row.name,
    phone: row.phone,
    email: row.email || '',
    business: row.business || '',
    source: row.source,
    requirement: row.requirement || '',
    branchId: row.branchId || null,
    followUpAt: row.followUpAt || null,
    assignedEmployeeId: row.assignedEmployeeId?._id
      ? { _id: row.assignedEmployeeId._id, name: row.assignedEmployeeId.name, email: row.assignedEmployeeId.email }
      : (row.assignedEmployeeId || null),
    status: row.status,
    notes: row.notes || '',
    convertedClientId: row.convertedClientId || null,
    convertedAt: row.convertedAt || null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
};

const followUpRange = (bucket, now) => {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const tomorrow = new Date(startOfToday.getTime() + 24 * 3600_000);
  const nextWeek = new Date(startOfToday.getTime() + 7 * 24 * 3600_000);
  switch (bucket) {
    case 'overdue': return { followUpAt: { $ne: null, $lt: now } };
    case 'today': return { followUpAt: { $gte: now, $lt: tomorrow } };
    case 'week': return { followUpAt: { $gte: tomorrow, $lt: nextWeek } };
    case 'later': return { followUpAt: { $gte: nextWeek } };
    case 'none': return { followUpAt: null };
    default: return null;
  }
};

export const leadMetrics = async (req, res) => {
  const ownerId = new mongoose.Types.ObjectId(String(req.caOwner));
  const filter = { owner: ownerId, archivedAt: null, ...leadScope(req) };
  if (req.caRole === 'employee' && !req.caPermissions?.includes('leads.read_all')) filter.assignedEmployeeId = new mongoose.Types.ObjectId(String(req.user._id));

  const [total, converted, bySource] = await Promise.all([
    CaLead.countDocuments(filter),
    CaLead.countDocuments({ ...filter, status: 'converted' }),
    CaLead.aggregate([
      { $match: filter },
      {
        $group: {
          _id: '$source',
          total: { $sum: 1 },
          converted: { $sum: { $cond: [{ $eq: ['$status', 'converted'] }, 1, 0] } },
        },
      },
      { $sort: { total: -1, _id: 1 } },
    ]),
  ]);

  res.json({
    success: true,
    data: {
      total,
      converted,
      conversionRate: total ? Math.round((converted / total) * 1000) / 10 : 0,
      bySource: bySource.map((row) => ({ source: row._id, total: row.total, converted: row.converted })),
    },
  });
};

export const listLeads = async (req, res) => {
  const now = new Date();
  const ownerId = new mongoose.Types.ObjectId(String(req.caOwner));
  const filter = { owner: ownerId, archivedAt: null, ...leadScope(req) };

  if (req.caRole === 'employee' && !req.caPermissions?.includes('leads.read_all')) {
    filter.assignedEmployeeId = new mongoose.Types.ObjectId(String(req.user._id));
  } else if (req.query.assignedEmployeeId) {
    filter.assignedEmployeeId = req.query.assignedEmployeeId === 'unassigned'
      ? null
      : new mongoose.Types.ObjectId(validId(req.query.assignedEmployeeId));
  }

  const requestedStatuses = String(req.query.status || '').trim();
  if (requestedStatuses) {
    if (requestedStatuses.toLowerCase() === 'all') {
      // Explicit "all" includes converted and lost.
    } else {
      const statuses = requestedStatuses.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
      if (!statuses.length || statuses.some((value) => !LEAD_STATUSES.includes(value))) {
        throw new ErrorHandler(400, 'Unknown lead status');
      }
      filter.status = { $in: statuses };
    }
  } else {
    filter.status = { $in: LEAD_PIPELINE_STATUSES };
  }

  if (req.query.source) {
    const source = String(req.query.source).toLowerCase();
    if (!LEAD_SOURCES.includes(source)) throw new ErrorHandler(400, 'Unknown lead source');
    filter.source = source;
  }

  const followUp = String(req.query.followUp || '').toLowerCase();
  if (followUp) {
    const range = followUpRange(followUp, now);
    if (!range) throw new ErrorHandler(400, 'Unknown follow-up filter');
    Object.assign(filter, range);
  }

  const search = String(req.query.search || '').trim().slice(0, 80);
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    filter.$or = [{ name: rx }, { phone: rx }, { email: rx }, { business: rx }, { requirement: rx }];
  }

  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const page = Math.max(1, Number(req.query.page) || 1);
  const total = await CaLead.countDocuments(filter);
  const rows = await CaLead.aggregate([
    { $match: filter },
    { $addFields: { _sortFollowUp: { $ifNull: ['$followUpAt', new Date('9999-12-31T00:00:00.000Z')] } } },
    { $sort: { _sortFollowUp: 1, updatedAt: -1 } },
    { $skip: (page - 1) * limit },
    { $limit: limit },
    { $lookup: { from: 'users', localField: 'assignedEmployeeId', foreignField: '_id', as: '_assignee', pipeline: [{ $project: { name: 1, email: 1 } }] } },
    { $addFields: { assignedEmployeeId: { $first: '$_assignee' } } },
    { $project: { _assignee: 0, _sortFollowUp: 0, __v: 0 } },
  ]);

  res.json({
    success: true,
    data: {
      leads: rows.map(serializeLead),
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      role: req.caRole,
    },
  });
};

export const createLead = async (req, res) => {
  const parsed = normalizeLeadInput(req.body || {}, { partial: false });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  const requestedAssignee = req.caRole === 'employee' ? req.user._id : (req.body?.assignedEmployeeId || null);
  const assignedEmployeeId = await assertEmployee(req.caOwner, requestedAssignee);
  const requestedBranch = req.caRole === 'admin' ? (req.body?.branchId || null) : (req.user.caBranchId || req.user.caAllowedBranchIds?.[0] || null);
  if (requestedBranch && !await CaBranch.exists({ _id: requestedBranch, owner: req.caOwner, active: true })) throw new ErrorHandler(400, 'Choose an active branch you can access');

  const row = await CaLead.create({
    owner: req.caOwner,
    branchId: requestedBranch,
    ...parsed.lead,
    source: parsed.lead.source || 'manual',
    status: parsed.lead.status || 'new',
    assignedEmployeeId,
    createdBy: req.user._id,
  });
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'lead.create', 'lead', row._id, { name: row.name, source: row.source });
  await notifyCa({
    owner: req.caOwner,
    branchId: row.branchId || null,
    recipient: assignedEmployeeId,
    actor: req.user._id,
    type: 'lead.assign',
    message: `New lead: ${row.name}`,
    link: `/dashboard/ca/leads?lead=${row._id}`,
  });
  res.status(201).json({ success: true, data: serializeLead(row) });
};

export const getLead = async (req, res) => {
  const row = await findLeadRow(req);
  await row.populate('assignedEmployeeId', 'name email');
  res.json({ success: true, data: serializeLead(row) });
};

export const updateLead = async (req, res) => {
  const row = await findLeadRow(req);
  const parsed = normalizeLeadInput(req.body || {}, { partial: true });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  const previousAssignee = row.assignedEmployeeId ? String(row.assignedEmployeeId) : '';

  Object.assign(row, parsed.lead);

  if (req.body?.branchId !== undefined && req.caRole === 'admin') {
    const branchId = req.body.branchId || null;
    if (branchId && !await CaBranch.exists({ _id: branchId, owner: req.caOwner, active: true })) throw new ErrorHandler(400, 'Choose an active branch');
    row.branchId = branchId;
    if (row.convertedClientId) await CaClient.updateOne({ _id: row.convertedClientId, owner: req.caOwner }, { $set: { branchId } });
  }

  if (req.body?.assignedEmployeeId !== undefined) {
    if (req.caRole === 'employee') {
      const requested = req.body.assignedEmployeeId || null;
      if (requested && String(requested) !== String(req.user._id)) {
        throw new ErrorHandler(403, 'You can only assign leads to yourself');
      }
      row.assignedEmployeeId = req.user._id;
    } else {
      row.assignedEmployeeId = await assertEmployee(req.caOwner, req.body.assignedEmployeeId || null);
    }
  }

  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'lead.update', 'lead', row._id, { status: row.status });
  if (row.assignedEmployeeId && String(row.assignedEmployeeId._id || row.assignedEmployeeId) !== previousAssignee) {
    await notifyCa({
      owner: req.caOwner,
      recipient: row.assignedEmployeeId._id || row.assignedEmployeeId,
      actor: req.user._id,
      type: 'lead.assign',
      message: `Lead assigned to you: ${row.name}`,
      link: `/dashboard/ca/leads?lead=${row._id}`,
    });
  }
  res.json({ success: true, data: serializeLead(row) });
};

export const deleteLead = async (req, res) => {
  const row = await CaLead.findOne({ _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...leadScope(req) });
  if (!row) throw new ErrorHandler(404, 'Lead not found');
  row.archivedAt = new Date();
  await row.save();
  await auditCa(req, 'lead.archive', 'lead', row._id, { name: row.name });
  res.json({ success: true, data: { archived: true } });
};

export const createPublicEnquiry = async (req, res) => {
  const parsed = normalizePublicEnquiryInput(req.body || {});
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  if (parsed.spam) return res.status(200).json({ success: true, data: { received: true } });

  // ponytail: single-firm deployment. Onboard multiple firms by routing the form
  // through a public workspace slug instead of the oldest settings row.
  const settings = await CaSettings.findOne().sort({ createdAt: 1 }).select('owner');
  if (!settings?.owner) throw new ErrorHandler(503, 'Enquiries are not open yet.');

  const row = await CaLead.create({
    owner: settings.owner,
    ...parsed.lead,
    assignedEmployeeId: settings.owner,
    consentAt: new Date(),
    createdBy: null,
  });
  await auditCa(
    { caOwner: settings.owner, ip: req.ip, headers: req.headers },
    'lead.enquiry',
    'lead',
    row._id,
    { name: row.name, source: 'website' },
  );
  await notifyCa({
    owner: settings.owner,
    recipient: settings.owner,
    type: 'lead.assign',
    message: `New website enquiry: ${row.name}`,
    link: `/dashboard/ca/leads?lead=${row._id}`,
  });
  res.status(201).json({ success: true, data: { received: true } });
};

export const convertLead = async (req, res) => {
  const lead = await findLeadRow(req);
  if (lead.status === 'converted' || lead.convertedClientId) {
    throw new ErrorHandler(409, 'This lead has already been converted.');
  }
  if (lead.status === 'lost') throw new ErrorHandler(400, 'Reopen the lead before converting it.');

  const serviceType = String(req.body?.serviceType || '').trim().slice(0, 80);
  if (!serviceType) throw new ErrorHandler(400, 'Choose a service for the first engagement.');

  let settings = await CaSettings.findOne({ owner: req.caOwner });
  if (!settings) settings = await CaSettings.create({ owner: req.caOwner });
  if (!settings.serviceTypes.some((service) => service.name === serviceType)) {
    throw new ErrorHandler(400, 'Choose a configured service.');
  }

  const parsed = normalizeEngagementInput({
    service: serviceType,
    financialYear: req.body?.financialYear || currentFinancialYear(),
    status: 'active',
  }, {
    serviceTypes: settings.serviceTypes,
    docTypes: allowedDocTypes(settings.customDocTypes),
  });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  const existing = await CaClient.exists({ owner: req.caOwner, phone: lead.phone });
  if (existing) throw new ErrorHandler(409, 'A client with this phone already exists.');

  const assignedEmployeeId = lead.assignedEmployeeId?._id || lead.assignedEmployeeId || req.user._id;
  const actor = String(req.user?.name || req.user?.email || 'system').slice(0, 120);
  const notes = [
    lead.business ? `Business: ${lead.business}` : '',
    lead.requirement ? `Requirement: ${lead.requirement}` : '',
    lead.notes,
  ].filter(Boolean).join('\n').slice(0, 2000);

  const client = await CaClient.create({
    owner: req.caOwner,
    branchId: lead.branchId || null,
    name: lead.name,
    phone: lead.phone,
    email: lead.email || '',
    serviceType,
    services: [serviceType],
    stage: settings.stages[0]?.key || 'enquiry',
    assignedEmployeeId,
    notes,
    specData: lead.business ? { businessName: lead.business } : {},
    profile: { financialYear: parsed.engagement.financialYear },
    requiredDocs: parsed.engagement.requiredDocs,
    logs: [buildLog(actor, 'created', `Converted from ${lead.source} lead`)],
  });

  await CaEngagement.create({
    owner: req.caOwner,
    branchId: lead.branchId || null,
    client: client._id,
    service: parsed.engagement.service,
    financialYear: parsed.engagement.financialYear,
    status: 'active',
    assignedEmployeeId,
    requiredDocs: parsed.engagement.requiredDocs,
    docChecklist: buildChecklist(parsed.engagement.requiredDocs),
    createdBy: req.user._id,
  });

  lead.status = 'converted';
  lead.convertedClientId = client._id;
  lead.convertedAt = new Date();
  lead.followUpAt = null;
  await lead.save();

  await auditCa(req, 'client.create', 'client', client._id, { name: client.name, sourceLeadId: lead._id });
  await auditCa(req, 'lead.convert', 'lead', lead._id, {
    clientId: client._id,
    source: lead.source,
    service: parsed.engagement.service,
    financialYear: parsed.engagement.financialYear,
  });
  await notifyCa({
    owner: req.caOwner,
    recipient: assignedEmployeeId,
    actor: req.user._id,
    client: client._id,
    type: 'client.assign',
    message: `${client.name} was assigned to you`,
    link: `/dashboard/ca/clients/${client._id}`,
  });

  res.status(201).json({
    success: true,
    data: { lead: serializeLead(lead), clientId: client._id, clientName: client.name },
  });
};
