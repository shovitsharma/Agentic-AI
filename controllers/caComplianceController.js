import mongoose from 'mongoose';
import CaComplianceRule from '../models/CaComplianceRule.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { SEED_RULES, normalizeRuleInput, ruleChanged, ruleSnapshot } from '../services/caCompliance.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const serialize = (row) => ({
  _id: row._id,
  name: row.name,
  service: row.service,
  frequency: row.frequency,
  dueDateRule: {
    basis: row.dueDateRule?.basis || 'days_after_period_end',
    day: row.dueDateRule?.day ?? null,
    month: row.dueDateRule?.month ?? null,
    monthsAfterPeriod: row.dueDateRule?.monthsAfterPeriod ?? 1,
    offsetDays: row.dueDateRule?.offsetDays ?? 0,
  },
  effectiveFrom: row.effectiveFrom || null,
  effectiveTo: row.effectiveTo || null,
  sourceNote: row.sourceNote || '',
  active: row.active,
  seeded: row.seeded,
  version: row.version,
  versions: (row.versions || []).slice(-20),
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const findRule = async (req) => {
  const row = await CaComplianceRule.findOne({ _id: validId(req.params.id), owner: req.caOwner });
  if (!row) throw new ErrorHandler(404, 'Rule not found');
  return row;
};

const applyInput = (row, parsed) => {
  row.name = parsed.name;
  row.service = parsed.service;
  row.frequency = parsed.frequency;
  row.dueDateRule = parsed.dueDateRule;
  row.effectiveFrom = parsed.effectiveFrom;
  row.effectiveTo = parsed.effectiveTo;
  row.sourceNote = parsed.sourceNote;
};

export const listComplianceRules = async (req, res) => {
  const filter = { owner: req.caOwner };
  if (req.caRole === 'employee') filter.active = true;
  const rules = await CaComplianceRule.find(filter).sort({ service: 1, name: 1 }).limit(300).lean();
  res.json({ success: true, data: { rules: rules.map(serialize) } });
};

export const createComplianceRule = async (req, res) => {
  const parsed = normalizeRuleInput(req.body || {});
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  const row = new CaComplianceRule({
    owner: req.caOwner,
    createdBy: req.user?._id || null,
    updatedBy: req.user?._id || null,
    active: typeof req.body?.active === 'boolean' ? req.body.active : true,
    seeded: false,
  });
  applyInput(row, parsed.rule);
  await row.save();

  await auditCa(req, 'compliance_rule.create', 'compliance_rule', row._id, { name: row.name, service: row.service });
  res.status(201).json({ success: true, data: serialize(row) });
};

export const updateComplianceRule = async (req, res) => {
  const row = await findRule(req);
  const parsed = normalizeRuleInput(req.body || {}, row);
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  if (ruleChanged(row, parsed.rule)) {
    row.versions = [...(row.versions || []), ruleSnapshot(row, req.user?._id || null)].slice(-50);
    row.version = (row.version || 1) + 1;
    applyInput(row, parsed.rule);
  }

  if (typeof req.body?.active === 'boolean') row.active = req.body.active;
  row.updatedBy = req.user?._id || null;
  await row.save();

  await auditCa(req, 'compliance_rule.update', 'compliance_rule', row._id, {
    name: row.name,
    version: row.version,
    active: row.active,
  });
  res.json({ success: true, data: serialize(row) });
};

export const deactivateComplianceRule = async (req, res) => {
  const row = await findRule(req);
  row.active = false;
  row.updatedBy = req.user?._id || null;
  await row.save();

  await auditCa(req, 'compliance_rule.deactivate', 'compliance_rule', row._id, { name: row.name, version: row.version });
  res.json({ success: true, data: serialize(row) });
};

// Rules arrive switched off with their source note, so the firm reads and confirms
// them before they start driving deadlines.
export const seedComplianceRules = async (req, res) => {
  const existing = await CaComplianceRule.find({ owner: req.caOwner }).select('name').lean();
  const taken = new Set(existing.map((row) => String(row.name).toLowerCase()));

  const created = [];
  for (const seed of SEED_RULES) {
    if (taken.has(seed.name.toLowerCase())) continue;
    const parsed = normalizeRuleInput(seed);
    if (!parsed.ok) continue;
    const row = new CaComplianceRule({
      owner: req.caOwner,
      createdBy: req.user?._id || null,
      updatedBy: req.user?._id || null,
      active: false,
      seeded: true,
    });
    applyInput(row, parsed.rule);
    await row.save();
    created.push(row);
  }

  if (created.length) {
    await auditCa(req, 'compliance_rule.seed', 'compliance_rule', null, { created: created.length });
  }

  const rules = await CaComplianceRule.find({ owner: req.caOwner }).sort({ service: 1, name: 1 }).limit(300).lean();
  res.status(201).json({
    success: true,
    data: { created: created.length, rules: rules.map(serialize) },
  });
};
