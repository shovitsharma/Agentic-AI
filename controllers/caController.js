import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaSettings from '../models/CaSettings.js';
import CaAuditLog from '../models/CaAuditLog.js';
import CaEngagement from '../models/CaEngagement.js';
import CaBranch from '../models/CaBranch.js';
import CaTask from '../models/CaTask.js';
import CaDeadline from '../models/CaDeadline.js';
import CaComplianceRule from '../models/CaComplianceRule.js';
import CaCustomRole from '../models/CaCustomRole.js';
import CaConsentRecord from '../models/CaConsentRecord.js';
import User from '../models/User.js';
import Flow from '../models/Flow.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { launchCall } from './telephonyController.js';
import { auditCa } from '../services/caAudit.js';
import { createCaDocDownloadUrl, deleteCaDocument, uploadCaDocument } from '../services/caStorage.js';
import { currentFinancialYear, normalizeCaProfile, normalizeEngagementInput, normalizeSelectedServices } from '../services/caProfile.js';
import { notifyCa } from '../services/caNotify.js';
import { generateDeadlines } from '../services/caDeadlines.js';
import { scanAndCreateFilingTasks } from '../services/caTasks.js';
import { SEED_RULES, normalizeRuleInput } from '../services/caCompliance.js';
import { dispatchCaWebhookEvent } from '../services/caWebhooks.js';
import { publishOperationEvent } from '../services/caOperationEngine.js';
import { CONSENT_LABELS, normalizeConsentInput } from '../services/caConsent.js';
import {
  PENDING_STATES,
  REQUEST_STATES,
  buildChecklist,
  ensureChecklist,
  pendingDocTypes,
  requiredDocsFromChecklist,
  serializeChecklist,
} from '../services/caChecklist.js';
import {
  CA_DEFAULT_STAGES,
  CA_DEFAULT_SERVICE_TYPES,
  CA_REMINDER_CHANNELS,
  allowedDocTypes,
  buildLog,
  docKeyFromLabel,
  docLabel,
  normalizeCustomDocTypes,
  normalizeDocTypes,
  normalizeServiceTypes,
  normalizeStages,
  resolveRequiredDocs,
  resolveTaskSteps,
  serializeCaClient,
} from '../services/caCore.js';

const DOC_STATUSES = ['received', 'verified', 'rejected'];

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const actorName = (req) => String(req.user?.name || req.user?.email || req.user?._id || 'system').slice(0, 120);

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const ensureSettings = async (owner) => {
  const existing = await CaSettings.findOne({ owner });
  if (existing) return existing;
  return CaSettings.findOneAndUpdate(
    { owner },
    { $setOnInsert: { owner } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
};

const employeeFilter = (owner) => ({ $or: [{ _id: owner }, { workspaceId: owner }], deletedAt: null });

const assertEmployee = async (owner, id) => {
  if (!id) return null;
  validId(id);
  const exists = await User.exists({ _id: id, ...employeeFilter(owner) });
  if (!exists) throw new ErrorHandler(400, 'Assigned employee not found in this workspace');
  return id;
};

const resolveBranch = async (req, requestedId) => {
  const fixedId = req.caRole === 'admin' ? (requestedId || null) : (req.user.caBranchId || null);
  if (!fixedId) return null;
  const branch = await CaBranch.findOne({ _id: fixedId, owner: req.caOwner, active: true }).select('_id').lean();
  if (!branch || (req.caRole !== 'admin' && !(req.user.caAllowedBranchIds || []).some((id) => String(id) === String(fixedId)) && String(req.user.caBranchId) !== String(fixedId))) throw new ErrorHandler(400, 'Choose an active branch you can access');
  return branch._id;
};

const stageKeys = (settings) => new Set((settings.stages || []).map((stage) => stage.key));

// Show the built-in steps in the editor even before the firm saves its own.
const serviceTypesPayload = (serviceTypes = []) => serviceTypes.map((service) => ({
  ...service,
  taskSteps: service.taskSteps !== undefined ? service.taskSteps : resolveTaskSteps(service.name, serviceTypes),
}));

const settingsPayload = (settings) => ({
  _id: settings._id,
  timezone: settings.timezone,
  businessStart: settings.businessStart,
  businessEnd: settings.businessEnd,
  frequencyHours: settings.frequencyHours,
  escalationAfterDays: settings.escalationAfterDays ?? 3,
  privacyNotice: settings.privacyNotice || '',
  privacyContactEmail: settings.privacyContactEmail || '',
  retentionDays: settings.retentionDays ?? 365,
  channel: settings.channel,
  voiceAgentId: settings.voiceAgentId || null,
  automationPaused: Boolean(settings.automationPaused),
  operationDefaults: settings.operationDefaults || {},
  stages: settings.stages,
  serviceTypes: serviceTypesPayload(settings.serviceTypes),
  customDocTypes: settings.customDocTypes || [],
  paymentQrCode: settings.paymentQrCode || {},
  templates: settings.templates,
});

const serializeClientWithEngagements = async (row) => {
  const engagements = await CaEngagement.find({ owner: row.owner, client: row._id, archivedAt: null })
    .populate('assignedEmployeeId', 'name email')
    .sort({ createdAt: 1 })
    .lean();
  const documents = Array.isArray(row.receivedDocs) ? row.receivedDocs : [];
  return {
    ...serializeCaClient(row),
    engagements: engagements.map((engagement) => {
      const scoped = documents.filter((doc) => String(doc.engagementId || '') === String(engagement._id));
      const entries = engagement.docChecklist?.length ? engagement.docChecklist : buildChecklist(engagement.requiredDocs || []);
      const checklist = serializeChecklist(entries, scoped);
      return {
        ...engagement,
        checklist,
        pendingDocs: checklist.filter((item) => PENDING_STATES.includes(item.status)).map((item) => item.docType),
      };
    }),
  };
};

// Service catalogues change over time (for example GST Registration gains a
// document). Existing engagements keep their old checklist forever, so the
// document vault hides the newly required files. Backfill any missing service
// documents on read; waived/custom rows are left untouched.
const backfillEngagementChecklists = async (row) => {
  const settings = await CaSettings.findOne({ owner: row.owner }).lean();
  const serviceTypes = settings?.serviceTypes?.length ? settings.serviceTypes : CA_DEFAULT_SERVICE_TYPES;
  const engagements = await CaEngagement.find({ owner: row.owner, client: row._id, archivedAt: null });
  for (const engagement of engagements) {
    const expected = resolveRequiredDocs(engagement.service, serviceTypes);
    if (!expected.length) continue;
    if (!Array.isArray(engagement.docChecklist)) engagement.docChecklist = [];
    const present = new Set(engagement.docChecklist.map((entry) => String(entry.docType || '').toUpperCase()));
    const missing = expected.filter((doc) => !present.has(String(doc).toUpperCase()));
    if (!missing.length) continue;
    for (const docType of missing) {
      engagement.docChecklist.push({ docType, status: 'required', note: '', custom: false });
    }
    engagement.requiredDocs = requiredDocsFromChecklist(engagement.docChecklist);
    await engagement.save();
  }
};

const syncClientEngagementSummary = async (row, settings) => {
  const engagements = await CaEngagement.find({ owner: row.owner, client: row._id, archivedAt: null })
    .select('service requiredDocs docChecklist pricePaise')
    .lean();
  row.services = [...new Set(engagements.map((item) => item.service).filter(Boolean))];
  const servicePrices = {};
  for (const item of engagements) {
    if (item.service && item.pricePaise != null) {
      servicePrices[item.service] = item.pricePaise;
    }
  }
  row.servicePrices = servicePrices;
  const docs = [...new Set(engagements.flatMap((item) => requiredDocsFromChecklist(
    item.docChecklist?.length ? item.docChecklist : item.requiredDocs || [],
  )))];
  row.requiredDocs = docs.length ? docs : resolveRequiredDocs(row.serviceType, settings.serviceTypes);
};

const findEngagementRow = async (req, row) => {
  const engagement = await CaEngagement.findOne({
    _id: validId(req.params.engagementId),
    owner: req.caOwner,
    client: row._id,
    archivedAt: null,
  });
  if (!engagement) throw new ErrorHandler(404, 'Engagement not found');
  return engagement;
};

const resolveTargetEngagement = async (req, row) => {
  const requested = req.body?.engagementId || req.query?.engagementId;
  if (requested) {
    const engagement = await CaEngagement.findOne({
      _id: validId(requested),
      owner: req.caOwner,
      client: row._id,
      archivedAt: null,
    });
    if (!engagement) throw new ErrorHandler(404, 'Engagement not found');
    return engagement;
  }
  const active = await CaEngagement.find({ owner: req.caOwner, client: row._id, archivedAt: null }).sort({ createdAt: 1 }).lean();
  if (!active.length) return null;
  const match = active.find((item) => item.service === row.serviceType);
  if (match) return match;
  return active.length === 1 ? active[0] : null;
};

const docNotifyTarget = (row, engagement, actor) => {
  const recipient = engagement?.assignedEmployeeId || row.assignedEmployeeId;
  if (!recipient) return null;
  return String(recipient) === String(actor) ? null : recipient;
};

const findClientRow = async (req) => {
  const row = await CaClient.findOne({
    _id: validId(req.params.id),
    owner: req.caOwner,
    archivedAt: null,
    ...req.caClientScope,
  });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  return row;
};

const listEmployees = async (owner, branchScope = {}) => {
  const filter = employeeFilter(owner);
  if (Object.keys(branchScope).length) filter.$and = [filter.$or ? { $or: filter.$or } : {}, { $or: [{ _id: owner }, branchScope] }, { deletedAt: null }];
  const rows = await User.find(filter).select('name email caRole avatar caBranchId caAllowedBranchIds caCustomRoleId').populate('caCustomRoleId', 'name').lean();
  return rows.map((row) => ({
    ...row,
    caRole: String(row._id) === String(owner) ? 'admin' : (['admin', 'manager'].includes(row.caRole) ? row.caRole : 'employee'),
  }));
};

export const getMeta = async (req, res) => {
  const settings = await ensureSettings(req.caOwner);
  const employees = await listEmployees(req.caOwner, req.caRole === 'admin' ? {} : req.caBranchScope);
  const voiceAgents = await Flow.find({
    user_id: req.caOwner,
    production: { $ne: false },
    paused: { $ne: true },
  }).select('_id flow_id role outbound_mode').sort({ updatedAt: -1 }).lean();
  res.json({
    success: true,
    data: {
      stages: settings.stages,
      serviceTypes: serviceTypesPayload(settings.serviceTypes),
      docTypes: allowedDocTypes(settings.customDocTypes),
      customDocTypes: settings.customDocTypes || [],
      reminderChannels: CA_REMINDER_CHANNELS,
      employees,
      branches: await CaBranch.find({ owner: req.caOwner, active: true }).select('_id name code').sort({ name: 1 }).lean(),
      voiceAgents: voiceAgents.map((agent) => ({ _id: agent._id, name: agent.flow_id || 'Untitled agent', mode: agent.outbound_mode })),
      templates: settings.templates,
    },
  });
};

export const listClients = async (req, res) => {
  const archived = req.query.archived === '1';
  if (archived && req.caRole !== 'admin') throw new ErrorHandler(403, 'Only a CA workspace admin can view archived clients');
  const filter = { owner: req.caOwner, archivedAt: archived ? { $ne: null } : null, ...req.caBranchScope };
  if (req.query.stage) filter.stage = String(req.query.stage).slice(0, 40);
  if (req.caRole === 'employee' && !req.caPermissions?.includes('clients.read_all')) {
    filter.assignedEmployeeId = req.user._id;
  } else if (req.query.assignedEmployeeId) {
    if (req.query.assignedEmployeeId === 'unassigned') filter.assignedEmployeeId = null;
    else filter.assignedEmployeeId = validId(req.query.assignedEmployeeId);
  }

  const service = String(req.query.service || '').trim().slice(0, 80);
  if (service) {
    filter.$and = [{ $or: [{ services: service }, { serviceType: service }] }];
  }

  if (req.query.pendingDocs === '1') {
    // Same rule as missingDocs(): received or verified documents count as present.
    const presentDocs = {
      $map: {
        input: { $filter: { input: '$receivedDocs', as: 'doc', cond: { $in: ['$$doc.status', ['received', 'verified']] } } },
        as: 'doc',
        in: '$$doc.docType',
      },
    };
    filter.$expr = { $gt: [{ $size: { $setDifference: ['$requiredDocs', presentDocs] } }, 0] };
  }

  const search = String(req.query.search || '').trim().slice(0, 80);
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    const conditions = [{ name: rx }, { phone: rx }, { email: rx }, { serviceType: rx }, { services: rx }];
    filter.$and = [...(filter.$and || []), { $or: conditions }];
  }

  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
  const page = Math.max(1, Number(req.query.page) || 1);
  const total = await CaClient.countDocuments(filter);
  const rows = await CaClient.find(filter)
    .populate('assignedEmployeeId', 'name email')
    .sort({ updatedAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean();
  res.json({
    success: true,
    data: {
      clients: rows.map(serializeCaClient),
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
    },
  });
};

const initializeClientDeadlinesAndTasks = async ({ owner, client, engagements, actorId }) => {
  try {
    const fy = client.profile?.financialYear || currentFinancialYear();
    const existingRules = await CaComplianceRule.find({ owner }).lean();
    const existingByName = new Map(existingRules.map((r) => [String(r.name).toLowerCase(), r]));

    // Seed any missing statutory rules and ensure rules for selected services are active
    for (const seed of SEED_RULES) {
      if (!existingByName.has(seed.name.toLowerCase())) {
        const parsed = normalizeRuleInput(seed);
        if (parsed.ok) {
          const ruleDoc = await CaComplianceRule.create({
            owner,
            ...parsed.rule,
            active: true,
            seeded: true,
            createdBy: actorId,
          });
          existingByName.set(seed.name.toLowerCase(), ruleDoc.toObject());
        }
      }
    }

    const clientServices = new Set([client.serviceType, ...(client.services || [])].map((s) => String(s).toLowerCase()));
    const matchingRules = [...existingByName.values()].filter((r) => {
      const s = String(r.service || '').toLowerCase();
      return clientServices.has(s) || (s === 'other' && clientServices.has('tds filing'));
    });

    const inactiveMatchingIds = matchingRules.filter((r) => !r.active).map((r) => r._id);
    if (inactiveMatchingIds.length) {
      await CaComplianceRule.updateMany({ _id: { $in: inactiveMatchingIds } }, { $set: { active: true } });
      matchingRules.forEach((r) => { r.active = true; });
    }

    await generateDeadlines({
      owner,
      client,
      engagements,
      rules: matchingRules.filter((r) => r.active),
      financialYear: fy,
      actorId,
      now: new Date(),
    });

    await scanAndCreateFilingTasks({
      now: new Date(),
      daysAhead: 10,
      owner,
      clientId: client._id,
    });
  } catch (err) {
    console.error('[CA] Error initializing deadlines and filing tasks:', err);
  }
};

export const createClient = async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  if (!name) throw new ErrorHandler(400, 'Client name is required');
  const phone = normalizePhoneNumber(req.body?.phone);
  if (!phone) throw new ErrorHandler(400, 'A valid phone number is required');
  if (await CaClient.exists({ owner: req.caOwner, phone })) throw new ErrorHandler(409, 'A client with this phone already exists');

  const settings = await ensureSettings(req.caOwner);
  const serviceCatalog = Array.isArray(settings.serviceTypes) ? settings.serviceTypes : [];
  let serviceTypes;
  if (req.body?.serviceTypes !== undefined) {
    const parsedServices = normalizeSelectedServices(req.body.serviceTypes, serviceCatalog);
    if (!parsedServices.ok) throw new ErrorHandler(400, parsedServices.error);
    serviceTypes = parsedServices.services;
  } else {
    const legacyService = String(req.body?.serviceType || '').trim().slice(0, 80);
    serviceTypes = legacyService ? [legacyService] : [];
  }
  const serviceType = serviceTypes[0] || '';
  const serviceDocs = serviceTypes.flatMap((service) => resolveRequiredDocs(service, serviceCatalog));
  const requiredDocs = req.body?.serviceTypes !== undefined
    ? [...new Set(serviceDocs)]
    : Array.isArray(req.body?.requiredDocs)
      ? normalizeDocTypes(req.body.requiredDocs, allowedDocTypes(settings.customDocTypes))
      : resolveRequiredDocs(serviceType, serviceCatalog);
  const requestedStage = String(req.body?.stage || '').trim();
  const stage = stageKeys(settings).has(requestedStage) ? requestedStage : (settings.stages[0]?.key || 'enquiry');
  const requestedAssignee = req.caRole === 'employee' ? req.user._id : (req.body?.assignedEmployeeId || null);
  const assignedEmployeeId = await assertEmployee(req.caOwner, requestedAssignee);
  const branchId = await resolveBranch(req, req.body?.branchId);
  const profileResult = normalizeCaProfile(req.body?.profile || {}, {});
  if (!profileResult.ok) throw new ErrorHandler(400, profileResult.error);

  const row = await CaClient.create({
    owner: req.caOwner,
    branchId,
    name,
    phone,
    email: String(req.body?.email || '').trim(),
    serviceType,
    services: serviceTypes,
    stage,
    assignedEmployeeId,
    notes: String(req.body?.notes || '').slice(0, 2000),
    specData: req.body?.specData && typeof req.body.specData === 'object' && !Array.isArray(req.body.specData) ? req.body.specData : {},
    profile: profileResult.profile,
    requiredDocs,
    logs: [buildLog(actorName(req), 'created', `Client ${name} added to ${stage}`)],
  });

  if (serviceTypes.length) {
    const tenureByService = req.body?.serviceTenures && typeof req.body.serviceTenures === 'object' && !Array.isArray(req.body.serviceTenures)
      ? req.body.serviceTenures
      : {};
    const pricesByService = req.body?.servicePrices && typeof req.body.servicePrices === 'object' && !Array.isArray(req.body.servicePrices)
      ? req.body.servicePrices
      : {};
    const filingConfigs = req.body?.serviceFilingConfigs && typeof req.body.serviceFilingConfigs === 'object' && !Array.isArray(req.body.serviceFilingConfigs)
      ? req.body.serviceFilingConfigs
      : {};
    const pickTenure = (service) => {
      const raw = Number(tenureByService[service]);
      return Number.isInteger(raw) && raw >= 1 && raw <= 60 ? raw : null;
    };
    const pickPrice = (service) => {
      const raw = pricesByService[service];
      if (raw !== undefined && raw !== null && raw !== '') {
        const num = Number(raw);
        if (Number.isFinite(num) && num >= 0 && num <= 100_000_000) {
          return Math.round(num);
        }
      }
      const defaultService = serviceCatalog.find(
        (item) => item.name?.trim().toLowerCase() === service.trim().toLowerCase()
      );
      return defaultService?.pricePaise ?? null;
    };
    const pickFilingConfig = (service) => {
      const raw = filingConfigs[service];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      return {
        scheme: String(raw.scheme || '').trim(),
        category: String(raw.category || '').trim(),
        gstr1Day: Number.isInteger(Number(raw.gstr1Day)) ? Number(raw.gstr1Day) : null,
        gstr3bDay: Number.isInteger(Number(raw.gstr3bDay)) ? Number(raw.gstr3bDay) : null,
        filingDay: Number.isInteger(Number(raw.filingDay)) ? Number(raw.filingDay) : null,
        targetFilingDate: raw.targetFilingDate ? new Date(raw.targetFilingDate) : null,
        notes: String(raw.notes || '').slice(0, 500),
      };
    };

    const clientServicePrices = {};
    for (const service of serviceTypes) {
      const price = pickPrice(service);
      if (price !== null) {
        clientServicePrices[service] = price;
      }
    }
    if (Object.keys(clientServicePrices).length > 0) {
      row.servicePrices = clientServicePrices;
      await row.save();
    }

    const createdEngagements = await CaEngagement.insertMany(serviceTypes.map((service) => {
      const checklist = resolveRequiredDocs(service, serviceCatalog);
      return {
        owner: req.caOwner,
        branchId,
        client: row._id,
        service,
        financialYear: profileResult.profile.financialYear || currentFinancialYear(),
        status: 'active',
        assignedEmployeeId,
        requiredDocs: checklist,
        docChecklist: buildChecklist(checklist),
        tenureMonths: pickTenure(service),
        pricePaise: pickPrice(service),
        filingConfig: pickFilingConfig(service),
        createdBy: req.user._id,
      };
    }));

    await initializeClientDeadlinesAndTasks({
      owner: req.caOwner,
      client: row,
      engagements: createdEngagements,
      actorId: req.user._id,
    });
  }

  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'client.create', 'client', row._id, { name: row.name });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'client.created', resource: 'client', resourceId: row._id, branchId });
  await notifyCa({
    owner: req.caOwner,
    recipient: assignedEmployeeId,
    actor: req.user._id,
    client: row._id,
    type: 'client.assign',
    message: `${name} was assigned to you`,
    link: `/dashboard/ca/clients/${row._id}`,
  });
  res.status(201).json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const getClient = async (req, res) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...req.caClientScope })
    .populate('assignedEmployeeId', 'name email')
    .populate('receivedDocs.uploadedBy', 'name')
    .populate('receivedDocs.versions.uploadedBy', 'name')
    .lean();
  if (!row) throw new ErrorHandler(404, 'Client not found');
  await backfillEngagementChecklists(row);
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const updateClient = async (req, res) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...req.caClientScope });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  const settings = await ensureSettings(req.caOwner);
  const changes = [];
  const consentRecords = [];

  if (req.body?.branchId !== undefined && req.caRole === 'admin') {
    row.branchId = await resolveBranch(req, req.body.branchId);
    changes.push('branch');
    await Promise.all([
      CaEngagement.updateMany({ owner: req.caOwner, client: row._id }, { $set: { branchId: row.branchId } }),
      CaTask.updateMany({ owner: req.caOwner, client: row._id }, { $set: { branchId: row.branchId } }),
    ]);
  }
  if (req.body?.branchId !== undefined && req.caRole !== 'admin') throw new ErrorHandler(403, 'Only workspace admins can move clients between branches');

  if (req.body?.name !== undefined) {
    const name = String(req.body.name || '').trim().slice(0, 120);
    if (!name) throw new ErrorHandler(400, 'Client name cannot be empty');
    row.name = name;
    changes.push('name');
  }
  if (req.body?.phone !== undefined) {
    const phone = normalizePhoneNumber(req.body.phone);
    if (!phone) throw new ErrorHandler(400, 'A valid phone number is required');
    if (await CaClient.exists({ owner: req.caOwner, phone, _id: { $ne: row._id } })) throw new ErrorHandler(409, 'A client with this phone already exists');
    row.phone = phone;
    changes.push('phone');
  }
  if (req.body?.email !== undefined) { row.email = String(req.body.email || '').trim(); changes.push('email'); }
  if (req.body?.notes !== undefined) { row.notes = String(req.body.notes || '').slice(0, 2000); changes.push('notes'); }
  if (req.body?.profile !== undefined) {
    const profileResult = normalizeCaProfile(req.body.profile, row.profile || {});
    if (!profileResult.ok) throw new ErrorHandler(400, profileResult.error);
    row.profile = profileResult.profile;
    changes.push('profile');
  }
  if (req.body?.stage !== undefined) {
    const stage = String(req.body.stage || '').trim();
    if (!stageKeys(settings).has(stage)) throw new ErrorHandler(400, 'Unknown pipeline stage');
    row.stage = stage;
    changes.push('stage');
  }
  if (req.body?.serviceType !== undefined) {
    row.serviceType = String(req.body.serviceType || '').trim().slice(0, 80);
    changes.push('service type');
    if (req.body?.requiredDocs === undefined) row.requiredDocs = resolveRequiredDocs(row.serviceType, settings.serviceTypes);
  }
  if (req.body?.requiredDocs !== undefined) {
    row.requiredDocs = normalizeDocTypes(req.body.requiredDocs, allowedDocTypes(settings.customDocTypes));
    changes.push('document checklist');
  }
  if (req.body?.assignedEmployeeId !== undefined && req.caRole !== 'employee') {
    row.assignedEmployeeId = await assertEmployee(req.caOwner, req.body.assignedEmployeeId || null);
    changes.push('assigned employee');
    await notifyCa({
      owner: req.caOwner,
      recipient: row.assignedEmployeeId,
      actor: req.user._id,
      client: row._id,
      type: 'client.assign',
      message: `${row.name} was assigned to you`,
      link: `/dashboard/ca/clients/${row._id}`,
    });
  }
  if (req.body?.reminderConfig && typeof req.body.reminderConfig === 'object') {
    const cfg = req.body.reminderConfig;
    if (cfg.active !== undefined) row.reminderConfig.active = !!cfg.active;
    if (cfg.frequencyHours !== undefined) {
      const hours = Number(cfg.frequencyHours);
      if (!Number.isFinite(hours) || hours < 1 || hours > 720) throw new ErrorHandler(400, 'Reminder frequency must be between 1 and 720 hours');
      row.reminderConfig.frequencyHours = hours;
    }
    if (cfg.channel !== undefined) {
      if (!CA_REMINDER_CHANNELS.includes(String(cfg.channel))) throw new ErrorHandler(400, 'Invalid reminder channel');
      row.reminderConfig.channel = String(cfg.channel);
    }
    changes.push('reminder settings');
  }

  if (req.body?.whatsappConsent !== undefined) {
    const parsed = normalizeConsentInput(req.body.whatsappConsent || {});
    if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
    if (parsed.consent.status !== (row.whatsappConsent?.status || 'unknown')) {
      row.whatsappConsent = {
        status: parsed.consent.status,
        at: new Date(),
        source: parsed.consent.source,
        note: parsed.consent.note,
        updatedBy: req.user?._id || null,
      };
      changes.push(`WhatsApp consent set to ${CONSENT_LABELS[parsed.consent.status]}`);
      consentRecords.push({ owner: req.caOwner, client: row._id, channel: 'whatsapp', status: parsed.consent.status, source: parsed.consent.source, note: parsed.consent.note, recordedBy: req.user?._id || null, recordedAt: row.whatsappConsent.at });
      if (parsed.consent.status === 'opted_out') {
        await publishOperationEvent({ owner: req.caOwner, client: row._id, eventKey: `client:${row._id}:opted-out:${row.whatsappConsent?.at?.getTime?.() || Date.now()}`, type: 'client.opted_out', source: 'staff', payload: { channel: 'whatsapp' } });
      }
    }
  }

  if (req.body?.dataConsent !== undefined) {
    const consent = req.body.dataConsent || {};
    const status = String(consent.status || '');
    if (!['unknown', 'consented', 'withdrawn'].includes(status)) throw new ErrorHandler(400, 'Choose a valid data consent status');
    if (status !== (row.dataConsent?.status || 'unknown')) {
      row.dataConsent = { status, at: new Date(), source: String(consent.source || 'manual').slice(0, 40), note: String(consent.note || '').trim().slice(0, 300), updatedBy: req.user?._id || null };
      changes.push(`data processing consent set to ${status}`);
      consentRecords.push({ owner: req.caOwner, client: row._id, channel: 'data_processing', status, source: row.dataConsent.source, note: row.dataConsent.note, recordedBy: req.user?._id || null, recordedAt: row.dataConsent.at });
    }
  }

  if (changes.length) row.logs.push(buildLog(actorName(req), 'updated', `Updated ${Array.from(new Set(changes)).join(', ')}`));
  await row.save();
  if (consentRecords.length) await CaConsentRecord.create(consentRecords);
  await row.populate('assignedEmployeeId', 'name email');
  if (changes.length) await auditCa(req, 'client.update', 'client', row._id, { fields: Array.from(new Set(changes)) });
  if (changes.length) await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'client.updated', resource: 'client', resourceId: row._id, branchId: row.branchId });
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const deleteClient = async (req, res) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  if (!row.archivedAt) {
    row.archivedAt = new Date();
    row.archivedBy = req.user._id;
    row.logs.push(buildLog(actorName(req), 'archived', 'Client archived'));
    await row.save();
  }
  await auditCa(req, 'client.archive', 'client', row._id, { name: row.name });
  await publishOperationEvent({ owner: req.caOwner, client: row._id, eventKey: `client:${row._id}:archived:${row.archivedAt.getTime()}`, type: 'client.archived', source: 'staff', payload: {} });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'client.archived', resource: 'client', resourceId: row._id, branchId: row.branchId });
  res.json({ success: true, data: { archived: true } });
};

export const restoreClient = async (req, res) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  if (row.archivedAt) {
    row.archivedAt = null;
    row.archivedBy = null;
    row.logs.push(buildLog(actorName(req), 'restored', 'Client restored'));
    await row.save();
  }
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'client.restore', 'client', row._id, { name: row.name });
  res.json({ success: true, data: serializeCaClient(row) });
};

export const moveStage = async (req, res) => {
  const settings = await ensureSettings(req.caOwner);
  const stage = String(req.body?.stage || '').trim();
  if (!stageKeys(settings).has(stage)) throw new ErrorHandler(400, 'Unknown pipeline stage');
  const row = await CaClient.findOneAndUpdate(
    { _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...req.caClientScope },
    { $set: { stage }, $push: { logs: buildLog(actorName(req), 'stage', `Moved to ${stage}`) } },
    { new: true },
  ).populate('assignedEmployeeId', 'name email');
  if (!row) throw new ErrorHandler(404, 'Client not found');
  await auditCa(req, 'client.stage', 'client', row._id, { stage });
  res.json({ success: true, data: serializeCaClient(row) });
};

export const updateSpec = async (req, res) => {
  const spec = req.body?.specData;
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new ErrorHandler(400, 'Spec data must be an object');
  if (JSON.stringify(spec).length > 32_000) throw new ErrorHandler(400, 'Spec data is too large');
  const row = await CaClient.findOneAndUpdate(
    { _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...req.caClientScope },
    { $set: { specData: spec }, $push: { logs: buildLog(actorName(req), 'spec', 'Updated client details') } },
    { new: true },
  );
  if (!row) throw new ErrorHandler(404, 'Client not found');
  await auditCa(req, 'client.spec', 'client', row._id, {});
  res.json({ success: true, data: serializeCaClient(row) });
};

export const listTeam = async (req, res) => {
  res.json({ success: true, data: { employees: await listEmployees(req.caOwner, req.caRole === 'admin' ? {} : req.caBranchScope) } });
};

export const createTeamMember = async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  if (!name) throw new ErrorHandler(400, 'Employee name is required');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ErrorHandler(400, 'A valid email is required');
  if (password.length < 8) throw new ErrorHandler(400, 'Password must be at least 8 characters');
  if (await User.exists({ email })) throw new ErrorHandler(409, 'An account with this email already exists');
  const branchId = await resolveBranch(req, req.body?.caBranchId);
  const row = await User.create({
    name,
    email,
    password,
    workspaceId: req.caOwner,
    caRole: 'employee',
    caBranchId: branchId,
  });
  await auditCa(req, 'team.create', 'team', row._id, { name: row.name, email: row.email, role: 'employee', branchId });
  res.status(201).json({ success: true, data: { _id: row._id, name: row.name, email: row.email, caRole: 'employee', caBranchId: branchId, caCustomRoleId: null } });
};

export const updateTeamMember = async (req, res) => {
  const id = validId(req.params.id);
  if (String(id) === String(req.caOwner)) throw new ErrorHandler(400, 'The workspace owner role cannot be changed');
  const current = await User.findOne({ _id: id, workspaceId: req.caOwner, deletedAt: null }).select('caRole').lean();
  if (!current) throw new ErrorHandler(404, 'Employee not found');
  const role = String(req.body?.caRole || current.caRole || 'employee');
  if (!['admin', 'manager', 'employee'].includes(role)) throw new ErrorHandler(400, 'Invalid CA role');
  const update = { caRole: role };
  if (req.body?.customRoleId !== undefined) {
    if (!req.body.customRoleId) update.caCustomRoleId = null;
    else {
      const customRole = await CaCustomRole.findOne({ _id: validId(req.body.customRoleId), owner: req.caOwner, active: true }).select('_id');
      if (!customRole) throw new ErrorHandler(400, 'Choose an active custom role from this workspace');
      update.caCustomRoleId = customRole._id;
      update.caRole = 'employee';
    }
  } else if (role !== 'employee') update.caCustomRoleId = null;
  if (req.body?.caBranchId !== undefined) update.caBranchId = await resolveBranch(req, req.body.caBranchId);
  if (req.body?.caAllowedBranchIds !== undefined) {
    if (!Array.isArray(req.body.caAllowedBranchIds) || req.body.caAllowedBranchIds.length > 20) throw new ErrorHandler(400, 'Choose up to 20 allowed branches');
    const validBranches = await CaBranch.countDocuments({ owner: req.caOwner, active: true, _id: { $in: req.body.caAllowedBranchIds } });
    if (validBranches !== new Set(req.body.caAllowedBranchIds.map(String)).size) throw new ErrorHandler(400, 'One or more branches are invalid');
    update.caAllowedBranchIds = req.body.caAllowedBranchIds;
  }
  const row = await User.findOneAndUpdate(
    { _id: id, workspaceId: req.caOwner, deletedAt: null },
    { $set: update },
    { new: true },
  ).select('name email caRole caBranchId caAllowedBranchIds caCustomRoleId').populate('caCustomRoleId', 'name');
  if (!row) throw new ErrorHandler(404, 'Employee not found');
  await auditCa(req, 'team.update', 'team', row._id, { role: row.caRole });
  res.json({ success: true, data: row });
};

export const deleteTeamMember = async (req, res) => {
  const id = validId(req.params.id);
  if (String(id) === String(req.caOwner)) throw new ErrorHandler(400, 'The workspace owner cannot be removed');
  const row = await User.findOneAndUpdate(
    { _id: id, workspaceId: req.caOwner, deletedAt: null },
    { $set: { deletedAt: new Date(), deletedBy: req.user._id }, $unset: { refreshToken: 1 } },
    { new: true },
  ).select('name email');
  if (!row) throw new ErrorHandler(404, 'Employee not found');
  await CaClient.updateMany({ owner: req.caOwner, assignedEmployeeId: row._id }, { $set: { assignedEmployeeId: null } });
  await auditCa(req, 'team.remove', 'team', row._id, { name: row.name, email: row.email });
  res.json({ success: true, data: { deleted: true } });
};

export const getSettings = async (req, res) => {
  const settings = await ensureSettings(req.caOwner);
  res.json({ success: true, data: settingsPayload(settings) });
};

export const updateSettings = async (req, res) => {
  const settings = await ensureSettings(req.caOwner);
  const body = req.body || {};

  if (body.timezone !== undefined) {
    const timezone = String(body.timezone || '').trim();
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date()); } catch { throw new ErrorHandler(400, 'Invalid timezone'); }
    settings.timezone = timezone;
  }
  const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (body.businessStart !== undefined) {
    if (!timePattern.test(String(body.businessStart))) throw new ErrorHandler(400, 'Business start must be HH:MM');
    settings.businessStart = String(body.businessStart);
  }
  if (body.businessEnd !== undefined) {
    if (!timePattern.test(String(body.businessEnd))) throw new ErrorHandler(400, 'Business end must be HH:MM');
    settings.businessEnd = String(body.businessEnd);
  }
  if (settings.businessStart >= settings.businessEnd) throw new ErrorHandler(400, 'Business hours must end after they start');
  if (body.frequencyHours !== undefined) {
    const hours = Number(body.frequencyHours);
    if (!Number.isFinite(hours) || hours < 1 || hours > 720) throw new ErrorHandler(400, 'Reminder frequency must be between 1 and 720 hours');
    settings.frequencyHours = hours;
  }
  if (body.channel !== undefined) {
    if (!CA_REMINDER_CHANNELS.includes(String(body.channel))) throw new ErrorHandler(400, 'Invalid reminder channel');
    settings.channel = String(body.channel);
  }
  if (body.escalationAfterDays !== undefined) {
    const days = Number(body.escalationAfterDays);
    if (!Number.isFinite(days) || days < 0 || days > 90) throw new ErrorHandler(400, 'Escalate overdue work after 0 to 90 days');
    settings.escalationAfterDays = Math.trunc(days);
  }
  if (body.privacyNotice !== undefined) settings.privacyNotice = String(body.privacyNotice || '').trim().slice(0, 4000);
  if (body.privacyContactEmail !== undefined) {
    const email = String(body.privacyContactEmail || '').trim().toLowerCase();
    if (email && !/^\S+@\S+\.\S+$/.test(email)) throw new ErrorHandler(400, 'Enter a valid privacy contact email');
    settings.privacyContactEmail = email;
  }
  if (body.retentionDays !== undefined) {
    const days = Number(body.retentionDays);
    if (!Number.isInteger(days) || days < 30 || days > 3650) throw new ErrorHandler(400, 'Retention period must be between 30 and 3650 days');
    settings.retentionDays = days;
  }
  if (body.voiceAgentId !== undefined) {
    if (!body.voiceAgentId) settings.voiceAgentId = null;
    else {
      validId(body.voiceAgentId);
      const agent = await Flow.exists({ _id: body.voiceAgentId, user_id: req.caOwner, production: { $ne: false }, paused: { $ne: true } });
      if (!agent) throw new ErrorHandler(400, 'Choose an active voice agent from this workspace');
      settings.voiceAgentId = body.voiceAgentId;
    }
  }
  if (body.automationPaused !== undefined) settings.automationPaused = Boolean(body.automationPaused);
  if (body.operationDefaults && typeof body.operationDefaults === 'object') {
    const defaults = body.operationDefaults;
    if (defaults.preferredChannels !== undefined) {
      if (!Array.isArray(defaults.preferredChannels) || !defaults.preferredChannels.length || defaults.preferredChannels.some((channel) => !['voice', 'whatsapp', 'email'].includes(String(channel)))) throw new ErrorHandler(400, 'Choose valid default operation channels');
      settings.operationDefaults.preferredChannels = [...new Set(defaults.preferredChannels.map(String))].slice(0, 3);
    }
    if (defaults.minIntervalMinutes !== undefined) {
      const value = Number(defaults.minIntervalMinutes);
      if (!Number.isInteger(value) || value < 15 || value > 365 * 24 * 60) throw new ErrorHandler(400, 'Operation interval must be between 15 minutes and one year');
      settings.operationDefaults.minIntervalMinutes = value;
    }
    if (defaults.maxDurationDays !== undefined) {
      const value = Number(defaults.maxDurationDays);
      if (!Number.isInteger(value) || value < 1 || value > 365) throw new ErrorHandler(400, 'Operation duration must be between 1 and 365 days');
      settings.operationDefaults.maxDurationDays = value;
    }
    if (defaults.completionRule !== undefined && !['received', 'verified', 'paid'].includes(String(defaults.completionRule))) throw new ErrorHandler(400, 'Invalid default completion rule');
    if (defaults.completionRule !== undefined) settings.operationDefaults.completionRule = String(defaults.completionRule);
    if (defaults.escalationAfterAttempts !== undefined) {
      const value = Number(defaults.escalationAfterAttempts);
      if (!Number.isInteger(value) || value < 1 || value > 20) throw new ErrorHandler(400, 'Escalation attempts must be between 1 and 20');
      settings.operationDefaults.escalationAfterAttempts = value;
    }
    if (defaults.maxAttempts && typeof defaults.maxAttempts === 'object') {
      for (const channel of ['voice', 'whatsapp', 'email']) {
        if (defaults.maxAttempts[channel] === undefined) continue;
        const value = Number(defaults.maxAttempts[channel]);
        if (!Number.isInteger(value) || value < 1 || value > 20) throw new ErrorHandler(400, 'Channel attempt caps must be between 1 and 20');
        settings.operationDefaults.maxAttempts[channel] = value;
      }
    }
  }
  if (body.stages !== undefined) settings.stages = normalizeStages(body.stages);
  if (body.customDocTypes !== undefined) {
    const previousKeys = (settings.customDocTypes || []).map((doc) => doc.key);
    settings.customDocTypes = normalizeCustomDocTypes(body.customDocTypes, settings.customDocTypes);
    const nextKeys = new Set(settings.customDocTypes.map((doc) => doc.key));
    const removedKeys = previousKeys.filter((key) => !nextKeys.has(key));
    if (removedKeys.length) {
      await CaClient.updateMany({ owner: req.caOwner }, { $pull: { requiredDocs: { $in: removedKeys } } });
    }
    if (body.serviceTypes === undefined) {
      settings.serviceTypes = normalizeServiceTypes(settings.serviceTypes, allowedDocTypes(settings.customDocTypes));
    }
  }
  if (body.serviceTypes !== undefined) settings.serviceTypes = normalizeServiceTypes(body.serviceTypes, allowedDocTypes(settings.customDocTypes));
  if (body.templates && typeof body.templates === 'object') {
    for (const key of ['docReminder', 'docConfirmation', 'activityUpdate', 'payment', 'deadlineAlert']) {
      if (body.templates[key] === undefined) continue;
      settings.templates[key] = {
        name: String(body.templates[key]?.name || '').trim().slice(0, 120),
        language: String(body.templates[key]?.language || 'en').trim().slice(0, 20) || 'en',
      };
    }
  }
  if (body.paymentQrCode && typeof body.paymentQrCode === 'object') {
    const current = settings.paymentQrCode || {};
    settings.paymentQrCode = {
      url: typeof body.paymentQrCode.url === 'string' ? body.paymentQrCode.url.trim() : (current.url || ''),
      upiId: typeof body.paymentQrCode.upiId === 'string' ? body.paymentQrCode.upiId.trim().slice(0, 100) : (current.upiId || ''),
      accountName: typeof body.paymentQrCode.accountName === 'string' ? body.paymentQrCode.accountName.trim().slice(0, 150) : (current.accountName || ''),
      accountNumber: typeof body.paymentQrCode.accountNumber === 'string' ? body.paymentQrCode.accountNumber.trim().slice(0, 50) : (current.accountNumber || ''),
      ifsc: typeof body.paymentQrCode.ifsc === 'string' ? body.paymentQrCode.ifsc.trim().toUpperCase().slice(0, 20) : (current.ifsc || ''),
    };
  }
  await settings.save();
  await auditCa(req, 'settings.update', 'settings', settings._id, { fields: Object.keys(body) });
  res.json({ success: true, data: settingsPayload(settings) });
};

export const triggerCall = async (req, res) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...req.caClientScope });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  const settings = await ensureSettings(req.caOwner);
  if (!settings.voiceAgentId) throw new ErrorHandler(400, 'Choose a voice agent in CA settings first');
  const ownerUser = await User.findById(req.caOwner).select('name email');
  if (!ownerUser) throw new ErrorHandler(404, 'Workspace owner account not found');

  const missing = serializeCaClient(row).missingDocs;
  const data = await launchCall({
    user: ownerUser,
    agent_id: settings.voiceAgentId,
    phone_number: row.phone,
    source: 'ca',
    dynamicData: {
      ca_client_id: String(row._id),
      client_name: row.name,
      service_type: row.serviceType || '',
      missing_documents: missing.join(', '),
    },
  });
  row.pendingCall = { roomName: String(data?.room_name || data?.roomName || ''), purpose: 'manual call', startedAt: new Date() };
  row.logs.push(buildLog(actorName(req), 'call', 'Voice call triggered'));
  await row.save();
  await auditCa(req, 'call.trigger', 'client', row._id, { roomName: row.pendingCall.roomName });
  res.json({ success: true, data: serializeCaClient(row) });
};

export const cancelCall = async (req, res) => {
  const row = await CaClient.findOne({ _id: validId(req.params.id), owner: req.caOwner, archivedAt: null, ...req.caClientScope });
  if (!row) throw new ErrorHandler(404, 'Client not found');
  row.pendingCall = { roomName: '', purpose: '', startedAt: null, syncedAt: null };
  row.logs.push(buildLog(actorName(req), 'call', 'Pending call cleared'));
  await row.save();
  await auditCa(req, 'call.cancel', 'client', row._id, {});
  res.json({ success: true, data: serializeCaClient(row) });
};

export const addClientDoc = async (req, res) => {
  const row = await findClientRow(req);
  const settings = await ensureSettings(req.caOwner);
  const docType = normalizeDocTypes([req.body?.docType], allowedDocTypes(settings.customDocTypes))[0];
  if (!docType) throw new ErrorHandler(400, 'Unknown document type');
  const status = DOC_STATUSES.includes(String(req.body?.status)) ? String(req.body.status) : 'received';
  const engagement = await resolveTargetEngagement(req, row);
  const existing = row.receivedDocs.find((doc) => doc.docType === docType && String(doc.engagementId || '') === String(engagement?._id || ''));

  if (existing) {
    existing.status = status;
    existing.filename = String(req.body?.filename || '').trim().slice(0, 200) || existing.filename;
    existing.extractedId = String(req.body?.extractedId || '').trim().slice(0, 80) || existing.extractedId;
    existing.receivedAt = new Date();
  } else {
    row.receivedDocs.push({
      docType,
      filename: String(req.body?.filename || '').trim().slice(0, 200),
      extractedId: String(req.body?.extractedId || '').trim().slice(0, 80),
      status,
      source: 'manual',
      engagementId: engagement?._id || null,
      financialYear: engagement?.financialYear || '',
      uploadedBy: req.user._id,
      receivedAt: new Date(),
    });
  }

  row.logs.push(buildLog(actorName(req), 'document', `Marked ${docLabel(docType, settings.customDocTypes)} as ${status} manually`));
  await row.save();
  await auditCa(req, 'document.add', 'client', row._id, { docType, status, engagementId: engagement?._id || null });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: existing ? 'document.updated' : 'document.created', resource: 'document', resourceId: existing?._id || row.receivedDocs.at(-1)?._id, clientId: row._id, branchId: row.branchId });
  const operationEventType = status === 'verified' ? 'document.verified' : status === 'rejected' ? 'document.rejected' : 'document.received';
  await publishOperationEvent({ owner: req.caOwner, client: row._id, eventKey: `document:${existing?._id || row.receivedDocs.at(-1)?._id}:${operationEventType}:${row.receivedDocs.at(-1)?.receivedAt?.getTime?.() || Date.now()}`, type: operationEventType, source: 'staff', payload: { resourceId: String(existing?._id || row.receivedDocs.at(-1)?._id || ''), docType, status, engagementId: engagement?._id || null } });
  await notifyCa({
    owner: req.caOwner,
    recipient: docNotifyTarget(row, engagement, req.user._id),
    actor: req.user._id,
    client: row._id,
    engagementId: engagement?._id || null,
    type: 'document.upload',
    message: `${docLabel(docType, settings.customDocTypes)} marked ${status} for ${row.name}`,
    link: `/dashboard/ca/clients/${row._id}`,
  });
  res.status(201).json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const updateClientDoc = async (req, res) => {
  const row = await findClientRow(req);
  const doc = row.receivedDocs.id(validId(req.params.docId));
  if (!doc) throw new ErrorHandler(404, 'Document not found');
  const status = String(req.body?.status || '');
  if (!DOC_STATUSES.includes(status)) throw new ErrorHandler(400, 'Invalid document status');
  const settings = await ensureSettings(req.caOwner);
  const engagement = doc.engagementId
    ? await CaEngagement.findOne({ _id: doc.engagementId, owner: req.caOwner, client: row._id, archivedAt: null })
    : await resolveTargetEngagement(req, row);
  doc.status = status;
  if (status === 'rejected') doc.rejectionReason = String(req.body?.reason || '').trim().slice(0, 200);
  if (status === 'verified' && doc.verification) {
    doc.verification.status = 'matched';
  }
  row.logs.push(buildLog(actorName(req), 'document', `Marked ${docLabel(doc.docType, settings.customDocTypes)} as ${status}`));
  await row.save();
  await auditCa(req, 'document.status', 'client', row._id, { docType: doc.docType, status });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'document.updated', resource: 'document', resourceId: doc._id, clientId: row._id, branchId: row.branchId });
  const operationEventType = status === 'verified' ? 'document.verified' : status === 'rejected' ? 'document.rejected' : 'document.received';
  await publishOperationEvent({ owner: req.caOwner, client: row._id, eventKey: `document:${doc._id}:${operationEventType}:${Date.now()}`, type: operationEventType, source: 'staff', payload: { resourceId: String(doc._id), docType: doc.docType, status, reason: doc.rejectionReason || '' } });
  if (status !== 'received') {
    const recipient = docNotifyTarget(row, engagement, req.user._id) || (doc.uploadedBy && String(doc.uploadedBy) !== String(req.user._id) ? doc.uploadedBy : null);
    await notifyCa({
      owner: req.caOwner,
      recipient,
      actor: req.user._id,
      client: row._id,
      engagementId: engagement?._id || null,
      type: status === 'verified' ? 'document.verify' : 'document.reject',
      message: `${docLabel(doc.docType, settings.customDocTypes)} was ${status} for ${row.name}`,
      link: `/dashboard/ca/clients/${row._id}`,
    });
  }
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const removeClientDoc = async (req, res) => {
  const row = await findClientRow(req);
  const doc = row.receivedDocs.id(validId(req.params.docId));
  if (!doc) throw new ErrorHandler(404, 'Document not found');
  const settings = await ensureSettings(req.caOwner);
  const label = docLabel(doc.docType, settings.customDocTypes);
  const removedDocId = doc._id;
  const storages = [doc.storage, ...(doc.versions || []).map((version) => version.storage)].filter((entry) => entry?.publicId);
  row.receivedDocs.pull({ _id: doc._id });
  row.logs.push(buildLog(actorName(req), 'document', `Removed ${label}`));
  await row.save();
  for (const storage of storages) await deleteCaDocument(storage);
  await auditCa(req, 'document.remove', 'client', row._id, { docType: doc.docType });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'document.deleted', resource: 'document', resourceId: doc._id, clientId: row._id, branchId: row.branchId });
  await publishOperationEvent({ owner: req.caOwner, client: row._id, eventKey: `document:${removedDocId}:document.removed:${Date.now()}`, type: 'document.removed', source: 'staff', payload: { resourceId: String(removedDocId), docType: doc.docType } });
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const uploadClientDoc = async (req, res) => {
  const row = await findClientRow(req);
  if (!req.file) throw new ErrorHandler(400, 'Choose a PDF, image, Word, Excel, CSV, or text file.');
  const settings = await ensureSettings(req.caOwner);
  const docType = normalizeDocTypes([req.body?.docType], allowedDocTypes(settings.customDocTypes))[0];
  if (!docType) throw new ErrorHandler(400, 'Unknown document type');

  const engagement = await resolveTargetEngagement(req, row);
  const storage = await uploadCaDocument(req.file.buffer, req.file, { ownerId: req.caOwner, clientId: row._id });
  const existing = row.receivedDocs.find((doc) => doc.docType === docType && String(doc.engagementId || '') === String(engagement?._id || ''));

  if (existing) {
    // Keep the previous file so older versions stay downloadable.
    if (existing.storage?.publicId) {
      const previousStorage = typeof existing.storage?.toObject === 'function'
        ? existing.storage.toObject()
        : { ...existing.storage };
      existing.versions.push({
        version: existing.version || 1,
        storage: previousStorage,
        uploadedBy: existing.uploadedBy || null,
        uploadedAt: existing.receivedAt || new Date(),
      });
    }
    existing.filename = storage.originalName;
    existing.cleanName = '';
    existing.status = 'received';
    existing.source = 'manual';
    existing.storage = storage;
    existing.version = (existing.version || 1) + 1;
    existing.uploadedBy = req.user._id;
    existing.engagementId = engagement?._id || null;
    existing.financialYear = engagement?.financialYear || '';
    existing.receivedAt = new Date();
  } else {
    row.receivedDocs.push({
      docType,
      filename: storage.originalName,
      status: 'received',
      source: 'manual',
      engagementId: engagement?._id || null,
      financialYear: engagement?.financialYear || '',
      version: 1,
      uploadedBy: req.user._id,
      storage,
      receivedAt: new Date(),
    });
  }

  row.logs.push(buildLog(actorName(req), 'document', `Uploaded ${docLabel(docType, settings.customDocTypes)}${existing ? ` (v${existing.version})` : ''}`));
  await row.save();
  await auditCa(req, 'document.upload', 'client', row._id, {
    docType,
    version: existing ? existing.version : 1,
    engagementId: engagement?._id || null,
    mimeType: storage.mimeType,
    bytes: storage.bytes,
  });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: existing ? 'document.updated' : 'document.created', resource: 'document', resourceId: existing?._id || row.receivedDocs.at(-1)?._id, clientId: row._id, branchId: row.branchId });
  const uploadedDoc = existing || row.receivedDocs.at(-1);
  await publishOperationEvent({ owner: req.caOwner, client: row._id, eventKey: `document:${uploadedDoc?._id}:document.received:${uploadedDoc?.receivedAt?.getTime?.() || Date.now()}`, type: 'document.received', source: 'staff', payload: { resourceId: String(uploadedDoc?._id || ''), docType, status: 'received', engagementId: engagement?._id || null } });
  await notifyCa({
    owner: req.caOwner,
    recipient: docNotifyTarget(row, engagement, req.user._id),
    actor: req.user._id,
    client: row._id,
    engagementId: engagement?._id || null,
    type: 'document.upload',
    message: `New ${docLabel(docType, settings.customDocTypes)} uploaded for ${row.name}`,
    link: `/dashboard/ca/clients/${row._id}`,
  });
  res.status(201).json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const getClientDocDownload = async (req, res) => {
  const row = await findClientRow(req);
  const doc = row.receivedDocs.id(validId(req.params.docId));
  if (!doc) throw new ErrorHandler(404, 'Document not found');

  const requestedVersion = Number(req.query.version) || 0;
  let target = doc.storage;
  if (requestedVersion > 0) {
    const historical = (doc.versions || []).find((entry) => Number(entry.version) === requestedVersion);
    target = historical?.storage || null;
  }
  if (!target?.publicId) throw new ErrorHandler(404, 'No file is stored for this document');
  const data = createCaDocDownloadUrl(target);
  res.json({ success: true, data: { ...data, inlineUrl: createCaDocDownloadUrl(target, { inline: true }).url, version: requestedVersion || doc.version || 1 } });
};

export const createEngagement = async (req, res) => {
  const row = await findClientRow(req);
  const settings = await ensureSettings(req.caOwner);
  const parsed = normalizeEngagementInput(req.body, {
    serviceTypes: settings.serviceTypes,
    docTypes: allowedDocTypes(settings.customDocTypes),
  });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  const requestedAssignee = req.caRole === 'employee' ? req.user._id : (req.body?.assignedEmployeeId || null);
  const assignedEmployeeId = await assertEmployee(req.caOwner, requestedAssignee);

  const engagement = await CaEngagement.create({
    owner: req.caOwner,
    branchId: row.branchId || null,
    client: row._id,
    tenureMonths: parsed.engagement.tenureMonths ?? 12,
    ...parsed.engagement,
    docChecklist: buildChecklist(parsed.engagement.requiredDocs),
    assignedEmployeeId,
    createdBy: req.user._id,
  });
  await syncClientEngagementSummary(row, settings);
  row.logs.push(buildLog(actorName(req), 'engagement', `Added ${engagement.service} ${engagement.financialYear} engagement`));
  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'engagement.create', 'client', row._id, {
    engagementId: engagement._id,
    service: engagement.service,
    financialYear: engagement.financialYear,
  });
  res.status(201).json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const updateEngagement = async (req, res) => {
  const row = await findClientRow(req);
  const engagement = await CaEngagement.findOne({
    _id: validId(req.params.engagementId),
    owner: req.caOwner,
    client: row._id,
    archivedAt: null,
  });
  if (!engagement) throw new ErrorHandler(404, 'Engagement not found');

  const settings = await ensureSettings(req.caOwner);
  const parsed = normalizeEngagementInput({
    service: engagement.service,
    financialYear: engagement.financialYear,
    status: engagement.status,
    requiredDocs: engagement.requiredDocs,
    notes: engagement.notes,
    tenureMonths: engagement.tenureMonths,
    pricePaise: engagement.pricePaise,
    ...(req.body || {}),
  }, {
    serviceTypes: settings.serviceTypes,
    docTypes: allowedDocTypes(settings.customDocTypes),
  });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  Object.assign(engagement, parsed.engagement);
  if (req.body?.assignedEmployeeId !== undefined) {
    engagement.assignedEmployeeId = req.caRole === 'employee'
      ? req.user._id
      : await assertEmployee(req.caOwner, req.body.assignedEmployeeId || null);
  }
  await engagement.save();
  await syncClientEngagementSummary(row, settings);
  row.logs.push(buildLog(actorName(req), 'engagement', `Updated ${engagement.service} ${engagement.financialYear} engagement`));
  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'engagement.update', 'client', row._id, { engagementId: engagement._id });
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const deleteEngagement = async (req, res) => {
  const row = await findClientRow(req);
  const engagement = await CaEngagement.findOne({
    _id: validId(req.params.engagementId),
    owner: req.caOwner,
    client: row._id,
    archivedAt: null,
  });
  if (!engagement) throw new ErrorHandler(404, 'Engagement not found');

  engagement.archivedAt = new Date();
  await engagement.save();
  const settings = await ensureSettings(req.caOwner);
  await syncClientEngagementSummary(row, settings);
  row.logs.push(buildLog(actorName(req), 'engagement', `Closed ${engagement.service} ${engagement.financialYear} engagement`));
  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'engagement.archive', 'client', row._id, { engagementId: engagement._id });
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const addChecklistItem = async (req, res) => {
  const row = await findClientRow(req);
  const engagement = await findEngagementRow(req, row);
  const settings = await ensureSettings(req.caOwner);

  let rawType = String(req.body?.docType || '').trim().toUpperCase();
  const customLabel = String(req.body?.customLabel || req.body?.label || req.body?.name || '').trim();
  const note = String(req.body?.note || '').trim().slice(0, 300);

  if ((rawType === 'OTHER' || !rawType) && (customLabel || note)) {
    const labelToUse = customLabel || note;
    const customKey = docKeyFromLabel(labelToUse);
    if (!settings.customDocTypes.some((d) => d.key === customKey)) {
      settings.customDocTypes.push({ key: customKey, label: labelToUse });
      await settings.save();
    }
    rawType = customKey;
  }

  const docType = normalizeDocTypes([rawType], allowedDocTypes(settings.customDocTypes))[0];
  if (!docType) throw new ErrorHandler(400, 'Unknown document type');
  ensureChecklist(engagement, resolveRequiredDocs(engagement.service, settings.serviceTypes));
  if (engagement.docChecklist.some((entry) => entry.docType === docType)) {
    throw new ErrorHandler(409, 'That document is already on the checklist');
  }
  const serviceDefaults = resolveRequiredDocs(engagement.service, settings.serviceTypes);
  engagement.docChecklist.push({
    docType,
    status: 'required',
    note: note || customLabel || '',
    custom: !serviceDefaults.includes(docType),
  });
  engagement.requiredDocs = requiredDocsFromChecklist(engagement.docChecklist);
  await engagement.save();
  await syncClientEngagementSummary(row, settings);
  row.logs.push(buildLog(actorName(req), 'checklist', `Added ${docLabel(docType, settings.customDocTypes)} to ${engagement.service} ${engagement.financialYear}`));
  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'checklist.add', 'client', row._id, { engagementId: engagement._id, docType });
  res.status(201).json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const updateChecklistItem = async (req, res) => {
  const row = await findClientRow(req);
  const engagement = await findEngagementRow(req, row);
  const settings = await ensureSettings(req.caOwner);
  const docType = String(req.params.docType || '').trim().toUpperCase();
  const entry = engagement.docChecklist.find((item) => item.docType === docType);
  if (!entry) throw new ErrorHandler(404, 'Checklist item not found');

  const status = String(req.body?.status || '').trim().toLowerCase();
  if (!REQUEST_STATES.includes(status)) throw new ErrorHandler(400, 'Invalid checklist status');
  const previous = entry.status;
  entry.status = status;
  if (req.body?.note !== undefined) entry.note = String(req.body.note || '').trim().slice(0, 300);
  if (status === 'requested') {
    entry.requestedAt = new Date();
    entry.requestedBy = req.user._id;
  }
  if (status === 'waived') {
    entry.waivedAt = new Date();
    entry.waivedBy = req.user._id;
  } else {
    entry.waivedAt = null;
    entry.waivedBy = null;
  }
  engagement.requiredDocs = requiredDocsFromChecklist(engagement.docChecklist);
  await engagement.save();
  await syncClientEngagementSummary(row, settings);
  row.logs.push(buildLog(actorName(req), 'checklist', `${docLabel(docType, settings.customDocTypes)} moved from ${previous} to ${status}`));
  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'checklist.update', 'client', row._id, { engagementId: engagement._id, docType, from: previous, to: status });
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const removeChecklistItem = async (req, res) => {
  const row = await findClientRow(req);
  const engagement = await findEngagementRow(req, row);
  const settings = await ensureSettings(req.caOwner);
  const docType = String(req.params.docType || '').trim().toUpperCase();
  const index = engagement.docChecklist.findIndex((item) => item.docType === docType);
  if (index < 0) throw new ErrorHandler(404, 'Checklist item not found');
  const entry = engagement.docChecklist[index];
  const hasFile = row.receivedDocs.some((doc) => doc.docType === docType && String(doc.engagementId || '') === String(engagement._id));
  if (hasFile) throw new ErrorHandler(409, 'Documents are already filed against this item. Waive it instead.');
  if (!entry.custom) throw new ErrorHandler(409, 'Service documents can be waived, not removed.');

  engagement.docChecklist.pull({ _id: entry._id });
  engagement.requiredDocs = requiredDocsFromChecklist(engagement.docChecklist);
  await engagement.save();
  await syncClientEngagementSummary(row, settings);
  row.logs.push(buildLog(actorName(req), 'checklist', `Removed ${docLabel(docType, settings.customDocTypes)} from ${engagement.service} ${engagement.financialYear}`));
  await row.save();
  await row.populate('assignedEmployeeId', 'name email');
  await auditCa(req, 'checklist.remove', 'client', row._id, { engagementId: engagement._id, docType });
  res.json({ success: true, data: await serializeClientWithEngagements(row) });
};

export const listAudit = async (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
  const filter = { owner: req.caOwner };
  if (req.query.entity) filter.entity = String(req.query.entity).slice(0, 40);
  if (req.query.entityId) filter.entityId = String(req.query.entityId).slice(0, 80);
  const entries = await CaAuditLog.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  res.json({ success: true, data: { entries } });
};

export const defaults = { CA_DEFAULT_STAGES, CA_DEFAULT_SERVICE_TYPES };
