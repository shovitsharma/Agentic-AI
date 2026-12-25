import mongoose from 'mongoose';
import crypto from 'node:crypto';
import CaProposal from '../models/CaProposal.js';
import CaLead from '../models/CaLead.js';
import CaClient from '../models/CaClient.js';
import CaBranch from '../models/CaBranch.js';
import CaProposalTemplate from '../models/CaProposalTemplate.js';
import { sendCaProposalEmail } from '../config/sendEmail.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { buildCaProposalPdf } from '../services/caProposalPdf.js';
import { createCaProposal, normalizeProposalInput } from '../services/caProposals.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const normalizedTemplate = (input) => {
  const name = String(input?.name || '').trim().slice(0, 120);
  if (!name) throw new ErrorHandler(400, 'Template name is required');
  const parsed = normalizeProposalInput({ ...input, recipient: { name: 'Template', email: 'template@example.com' } });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  return {
    name,
    service: parsed.proposal.service,
    scope: parsed.proposal.scope,
    terms: parsed.proposal.terms,
    items: parsed.proposal.items.map(({ description, quantity, unitPricePaise, discountBps, taxBps }) => ({ description, quantity, unitPricePaise, discountBps, taxBps })),
  };
};

export const listProposalTemplates = async (req, res) => {
  const templates = await CaProposalTemplate.find({ owner: req.caOwner, archivedAt: null }).sort({ name: 1 }).lean();
  res.json({ success: true, data: { templates } });
};

export const createProposalTemplate = async (req, res) => {
  try {
    const template = await CaProposalTemplate.create({ owner: req.caOwner, ...normalizedTemplate(req.body) });
    await auditCa(req, 'proposal.template.create', 'proposalTemplate', template._id, { name: template.name });
    res.status(201).json({ success: true, data: template });
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'A proposal template already has that name');
    throw error;
  }
};

export const updateProposalTemplate = async (req, res) => {
  const template = await CaProposalTemplate.findOne({ _id: validId(req.params.id), owner: req.caOwner, archivedAt: null });
  if (!template) throw new ErrorHandler(404, 'Proposal template not found');
  Object.assign(template, normalizedTemplate({ ...template.toObject(), ...req.body }));
  await template.save();
  await auditCa(req, 'proposal.template.update', 'proposalTemplate', template._id, { name: template.name });
  res.json({ success: true, data: template });
};

export const archiveProposalTemplate = async (req, res) => {
  const template = await CaProposalTemplate.findOneAndUpdate(
    { _id: validId(req.params.id), owner: req.caOwner, archivedAt: null },
    { $set: { archivedAt: new Date() } },
    { new: true },
  );
  if (!template) throw new ErrorHandler(404, 'Proposal template not found');
  await auditCa(req, 'proposal.template.archive', 'proposalTemplate', template._id, { name: template.name });
  res.json({ success: true, data: template });
};

export const listProposals = async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter = { owner: req.caOwner };
  if (req.caBranchScope && Object.keys(req.caBranchScope).length) filter.branchId = req.caBranchScope.branchId;
  if (req.query.status) filter.status = String(req.query.status);
  const [proposals, total] = await Promise.all([
    CaProposal.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CaProposal.countDocuments(filter),
  ]);
  res.json({ success: true, data: { proposals, total, page, pages: Math.ceil(total / limit) } });
};

export const createProposal = async (req, res) => {
  let branchId = req.user.caBranchId || null;
  if (req.body?.leadId) {
    const lead = await CaLead.findOne({ _id: validId(req.body.leadId), owner: req.caOwner, archivedAt: null, ...(req.caRole === 'employee' ? { assignedEmployeeId: req.user._id } : {}), ...req.caBranchScope }).select('branchId');
    if (!lead) throw new ErrorHandler(404, 'Lead not found');
    branchId = lead.branchId || null;
  } else if (req.body?.recipient?.email) {
    const clients = await CaClient.find({ owner: req.caOwner, email: String(req.body.recipient.email).trim().toLowerCase(), archivedAt: null, ...(req.caScopedClientIds ? { _id: { $in: req.caScopedClientIds } } : {}) }).select('branchId').limit(2).lean();
    if (clients.length === 1) branchId = clients[0].branchId || branchId;
    else if (req.caRole === 'admin' && req.body?.branchId) {
      if (!await CaBranch.exists({ _id: req.body.branchId, owner: req.caOwner, active: true })) throw new ErrorHandler(400, 'Choose an active branch');
      branchId = req.body.branchId;
    }
  }
  const result = await createCaProposal({ owner: req.caOwner, branchId, input: req.body || {}, createdBy: req.user?._id || null });
  if (!result.ok) throw new ErrorHandler(result.error === 'Proposal template not found' ? 404 : 400, result.error);
  await auditCa(req, 'proposal.create', 'proposal', result.proposal._id, { proposalNumber: result.proposal.proposalNumber });
  res.status(201).json({ success: true, data: result.proposal });
};

export const getProposal = async (req, res) => {
  const proposal = await CaProposal.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...req.caBranchScope }).lean();
  if (!proposal) throw new ErrorHandler(404, 'Proposal not found');
  res.json({ success: true, data: proposal });
};

export const updateProposal = async (req, res) => {
  const proposal = await CaProposal.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...req.caBranchScope });
  if (!proposal) throw new ErrorHandler(404, 'Proposal not found');
  if (proposal.status !== 'draft') throw new ErrorHandler(409, 'Only draft proposals can be edited');
  if (proposal.deliveryStatus === 'sending') throw new ErrorHandler(409, 'Proposal email is currently being sent');
  const parsed = normalizeProposalInput({ ...proposal.toObject(), ...req.body });
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  Object.assign(proposal, parsed.proposal);
  await proposal.save();
  await auditCa(req, 'proposal.update', 'proposal', proposal._id, { proposalNumber: proposal.proposalNumber });
  res.json({ success: true, data: proposal });
};

export const downloadProposalPdf = async (req, res) => {
  const proposal = await CaProposal.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...req.caBranchScope }).lean();
  if (!proposal) throw new ErrorHandler(404, 'Proposal not found');
  const pdf = buildCaProposalPdf(proposal);
  const filename = `${proposal.proposalNumber.replace(/[^a-zA-Z0-9-]/g, '-')}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', pdf.length);
  res.send(pdf);
};

export const sendProposal = async (req, res) => {
  const proposal = await CaProposal.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...req.caBranchScope });
  if (!proposal) throw new ErrorHandler(404, 'Proposal not found');
  if (proposal.status !== 'draft') throw new ErrorHandler(409, 'Only draft proposals can be shared');
  const claim = await CaProposal.updateOne({ _id: proposal._id, owner: req.caOwner, status: 'draft', deliveryStatus: { $ne: 'sending' } }, { $set: { deliveryStatus: 'sending' } });
  if (!claim.modifiedCount) throw new ErrorHandler(409, 'Proposal email is already being sent or the proposal changed');
  const token = crypto.randomBytes(32).toString('base64url');
  await CaProposal.updateOne({ _id: proposal._id }, { $set: { acceptanceTokenHash: crypto.createHash('sha256').update(token).digest('hex') } });
  const frontend = String(process.env.FRONTEND_URL || process.env.CLIENT_URL || 'http://localhost:3000').split(',')[0].trim().replace(/\/$/, '');
  const responseUrl = `${frontend}/proposal/respond/${token}`;
  let delivery;
  try {
    delivery = await sendCaProposalEmail({ to: proposal.recipient.email, proposalNumber: proposal.proposalNumber, responseUrl, pdf: buildCaProposalPdf(proposal.toObject()) });
  } catch (error) {
    await CaProposal.updateOne({ _id: proposal._id, owner: req.caOwner, deliveryStatus: 'sending' }, { $set: { deliveryStatus: 'failed' } });
    throw error;
  }
  if (!delivery.sent) {
    await CaProposal.updateOne({ _id: proposal._id, owner: req.caOwner, deliveryStatus: 'sending' }, { $set: { deliveryStatus: 'failed' } });
    throw new ErrorHandler(503, delivery.skipped === 'email-not-configured' ? 'Email is not configured' : 'Proposal email could not be sent');
  }
  proposal.status = 'sent';
  proposal.deliveryStatus = 'sent';
  proposal.sentAt = new Date();
  await proposal.save();
  await auditCa(req, 'proposal.send', 'proposal', proposal._id, { proposalNumber: proposal.proposalNumber, to: proposal.recipient.email });
  res.json({ success: true, data: proposal });
};
