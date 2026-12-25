import CaProposal from '../models/CaProposal.js';
import CaProposalSequence from '../models/CaProposalSequence.js';
import CaProposalTemplate from '../models/CaProposalTemplate.js';
import CaSettings from '../models/CaSettings.js';
import { financialYearLabel, normalizeInvoiceInput } from './caInvoices.js';

const validEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

export const formatProposalNumber = (financialYear, sequence) => `PROP/${financialYear}/${String(sequence).padStart(4, '0')}`;

export const normalizeProposalInput = (input = {}) => {
  const recipient = {
    name: String(input.recipient?.name || '').trim().slice(0, 120),
    phone: String(input.recipient?.phone || '').trim().slice(0, 30),
    email: String(input.recipient?.email || '').trim().toLowerCase().slice(0, 200),
    business: String(input.recipient?.business || '').trim().slice(0, 160),
  };
  const service = String(input.service || '').trim().slice(0, 80);
  const scope = String(input.scope || '').trim().slice(0, 5000);
  const terms = String(input.terms || '').trim().slice(0, 5000);
  if (!recipient.name) return { ok: false, error: 'Recipient name is required' };
  if (!validEmail(recipient.email)) return { ok: false, error: 'A valid recipient email is required' };
  if (!service) return { ok: false, error: 'Proposal service is required' };
  if (!scope) return { ok: false, error: 'Proposal scope is required' };
  const financialYear = String(input.financialYear || financialYearLabel()).trim();
  if (!/^\d{4}-\d{2}$/.test(financialYear)) return { ok: false, error: 'Financial year must use YYYY-YY format' };
  const amounts = normalizeInvoiceInput(input);
  if (!amounts.ok) return amounts;
  const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  if (expiresAt && !Number.isFinite(expiresAt.getTime())) return { ok: false, error: 'Expiry date is invalid' };
  return {
    ok: true,
    proposal: { recipient, service, scope, terms, financialYear, expiresAt, ...amounts.invoice },
  };
};

export const allocateProposalNumber = async (owner, date = new Date()) => {
  const settings = await CaSettings.findOne({ owner }).select('timezone').lean();
  const financialYear = financialYearLabel(date, settings?.timezone || 'Asia/Kolkata');
  const filter = { owner, financialYear };
  let row;
  try {
    row = await CaProposalSequence.findOneAndUpdate(filter, { $inc: { nextNumber: 1 }, $setOnInsert: filter }, { new: true, upsert: true, setDefaultsOnInsert: true }).lean();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    row = await CaProposalSequence.findOneAndUpdate(filter, { $inc: { nextNumber: 1 } }, { new: true }).lean();
  }
  if (!row) throw new Error('Could not allocate a proposal number');
  return { proposalNumber: formatProposalNumber(financialYear, row.nextNumber), financialYear };
};

export const createCaProposalTemplate = async ({ owner, input }) => {
  const parsed = normalizeProposalInput({ ...input, recipient: { name: 'Template', email: 'template@example.com' } });
  if (!parsed.ok) return parsed;
  const template = await CaProposalTemplate.create({
    owner,
    name: String(input.name || '').trim().slice(0, 120),
    service: parsed.proposal.service,
    scope: parsed.proposal.scope,
    terms: parsed.proposal.terms,
    items: parsed.proposal.items.map(({ description, quantity, unitPricePaise, discountBps, taxBps }) => ({ description, quantity, unitPricePaise, discountBps, taxBps })),
  });
  return { ok: true, template };
};

export const createCaProposal = async ({ owner, branchId = null, input, createdBy }) => {
  let source = input;
  let template = null;
  if (input.templateId) {
    template = await CaProposalTemplate.findOne({ _id: input.templateId, owner, archivedAt: null }).lean();
    if (!template) return { ok: false, error: 'Proposal template not found' };
    source = { ...template, ...input, items: input.items || template.items, service: input.service || template.service, scope: input.scope || template.scope, terms: input.terms || template.terms };
  }
  const parsed = normalizeProposalInput(source);
  if (!parsed.ok) return parsed;
  const { proposalNumber, financialYear } = await allocateProposalNumber(owner);
  const proposal = await CaProposal.create({
    owner,
    branchId,
    proposalNumber,
    financialYear,
    templateId: template?._id || null,
    templateName: template?.name || '',
    leadId: input.leadId || null,
    ...parsed.proposal,
    createdBy,
  });
  return { ok: true, proposal };
};
