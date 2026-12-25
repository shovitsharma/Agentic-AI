import crypto from 'node:crypto';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaProposal from '../models/CaProposal.js';
import CaSettings from '../models/CaSettings.js';
import { allocateInvoiceNumber, normalizeInvoiceInput } from './caInvoices.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { allowedDocTypes, buildLog } from './caCore.js';
import { buildChecklist } from './caChecklist.js';
import { normalizeEngagementInput } from './caProfile.js';

export const hashProposalResponseToken = (token) => crypto.createHash('sha256').update(String(token || '')).digest('hex');

const publicProposal = (proposal) => ({
  proposalNumber: proposal.proposalNumber,
  recipient: { name: proposal.recipient.name, business: proposal.recipient.business },
  service: proposal.service,
  scope: proposal.scope,
  terms: proposal.terms,
  items: proposal.items,
  subtotalPaise: proposal.subtotalPaise,
  discountPaise: proposal.discountPaise,
  taxPaise: proposal.taxPaise,
  totalPaise: proposal.totalPaise,
  status: proposal.status,
  expiresAt: proposal.expiresAt,
  acceptanceStatus: proposal.acceptanceStatus,
});

export const getProposalForResponse = async (token) => {
  if (!token || String(token).length > 128) return null;
  const proposal = await CaProposal.findOne({ acceptanceTokenHash: hashProposalResponseToken(token) });
  if (!proposal) return null;
  if (proposal.status === 'sent' && proposal.expiresAt && proposal.expiresAt <= new Date()) {
    await CaProposal.updateOne({ _id: proposal._id, status: 'sent' }, { $set: { status: 'expired' } });
    proposal.status = 'expired';
  }
  return publicProposal(proposal);
};

const ensureClient = async (proposal, phone) => {
  let client = await CaClient.findOne({ owner: proposal.owner, phone });
  if (client?.archivedAt) throw new Error('An archived client already uses this phone number; contact the firm to continue');
  if (client) return client;
  const settings = await CaSettings.findOne({ owner: proposal.owner }).lean();
  const docs = settings?.serviceTypes?.find((row) => row.name === proposal.service)?.requiredDocs || [];
  try {
    client = await CaClient.create({
      owner: proposal.owner,
      name: proposal.recipient.name,
      phone,
      email: proposal.recipient.email,
      serviceType: proposal.service,
      services: [proposal.service],
      stage: settings?.stages?.[0]?.key || 'enquiry',
      specData: proposal.recipient.business ? { businessName: proposal.recipient.business } : {},
      profile: { financialYear: proposal.financialYear },
      requiredDocs: docs,
      logs: [buildLog('Proposal acceptance', 'created', `Accepted proposal ${proposal.proposalNumber}`)],
    });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    client = await CaClient.findOne({ owner: proposal.owner, phone });
  }
  if (!client) throw new Error('Could not create or find the accepted proposal client');
  await CaProposal.updateOne({ _id: proposal._id, acceptedClientId: null }, { $set: { acceptedClientId: client._id } });
  return client;
};

const ensureEngagement = async (proposal, client) => {
  let engagement = proposal.acceptedEngagementId
    ? await CaEngagement.findOne({ _id: proposal.acceptedEngagementId, owner: proposal.owner, client: client._id })
    : await CaEngagement.findOne({ acceptedProposal: proposal._id })
      || await CaEngagement.findOne({ owner: proposal.owner, client: client._id, service: proposal.service, financialYear: proposal.financialYear, archivedAt: null });
  if (!engagement) {
    const settings = await CaSettings.findOne({ owner: proposal.owner }).lean();
    const parsed = normalizeEngagementInput({ service: proposal.service, financialYear: proposal.financialYear, status: 'active' }, {
      serviceTypes: settings?.serviceTypes || [], docTypes: allowedDocTypes(settings?.customDocTypes || []),
    });
    if (!parsed.ok) throw new Error(parsed.error);
    try {
      engagement = await CaEngagement.create({
        owner: proposal.owner,
        client: client._id,
        acceptedProposal: proposal._id,
        service: parsed.engagement.service,
        financialYear: parsed.engagement.financialYear,
        status: 'active',
        requiredDocs: parsed.engagement.requiredDocs,
        docChecklist: buildChecklist(parsed.engagement.requiredDocs),
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      engagement = await CaEngagement.findOne({ acceptedProposal: proposal._id })
        || await CaEngagement.findOne({ owner: proposal.owner, client: client._id, service: proposal.service, financialYear: proposal.financialYear, archivedAt: null });
    }
  }
  if (!engagement) throw new Error('Could not create or find the proposal engagement');
  if (!engagement.acceptedProposal) await CaEngagement.updateOne({ _id: engagement._id, acceptedProposal: null }, { $set: { acceptedProposal: proposal._id } });
  await CaProposal.updateOne({ _id: proposal._id, acceptedEngagementId: null }, { $set: { acceptedEngagementId: engagement._id } });
  return engagement;
};

const ensureInvoice = async (proposal, client, engagement) => {
  let invoice = proposal.acceptedInvoiceId
    ? await CaInvoice.findById(proposal.acceptedInvoiceId)
    : await CaInvoice.findOne({ acceptedProposal: proposal._id });
  if (invoice) return invoice;
  const normalized = normalizeInvoiceInput({ items: proposal.items.map(({ description, quantity, unitPricePaise, discountBps, taxBps }) => ({ description, quantity, unitPricePaise, discountBps, taxBps })), notes: `Created from proposal ${proposal.proposalNumber}` });
  if (!normalized.ok) throw new Error(normalized.error);
  const startYear = Number(String(proposal.financialYear).slice(0, 4));
  const invoiceDate = Number.isInteger(startYear) ? new Date(Date.UTC(startYear, 3, 1)) : new Date();
  const number = await allocateInvoiceNumber(proposal.owner, invoiceDate);
  try {
    invoice = await CaInvoice.create({ owner: proposal.owner, client: client._id, engagementId: engagement._id, acceptedProposal: proposal._id, ...number, ...normalized.invoice });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    invoice = await CaInvoice.findOne({ acceptedProposal: proposal._id });
  }
  if (!invoice) throw new Error('Could not create or find the proposal invoice');
  await CaProposal.updateOne({ _id: proposal._id, acceptedInvoiceId: null }, { $set: { acceptedInvoiceId: invoice._id } });
  return invoice;
};

export const respondToProposalRecord = async ({ proposal, decision, phone, ip = '', userAgent = '' }) => {
  if (!['accepted', 'rejected'].includes(decision)) return { status: 400, error: 'Choose accept or reject' };
  if (!proposal) return { status: 404, error: 'Proposal not found' };
  if (proposal.status === 'sent' && proposal.expiresAt && proposal.expiresAt <= new Date()) {
    await CaProposal.updateOne({ _id: proposal._id, status: 'sent' }, { $set: { status: 'expired' } });
    return { status: 410, error: 'This proposal has expired' };
  }
  if (proposal.status === 'accepted' && proposal.acceptanceStatus === 'completed') return { status: 200, data: { status: 'accepted', clientId: proposal.acceptedClientId, engagementId: proposal.acceptedEngagementId, invoiceId: proposal.acceptedInvoiceId } };
  if (proposal.status === 'rejected') return proposal.acceptanceStatus === 'rejected' && decision === 'rejected' ? { status: 200, data: { status: 'rejected' } } : { status: 409, error: 'Proposal response was already recorded' };
  const retryableAcceptance = proposal.status === 'accepted' && ['failed', 'processing'].includes(proposal.acceptanceStatus) && decision === 'accepted';
  if (proposal.status !== 'sent' && !retryableAcceptance) return { status: 409, error: 'This proposal is not awaiting a response' };
  if (decision === 'rejected') {
    const rejected = await CaProposal.findOneAndUpdate({ _id: proposal._id, status: 'sent' }, { $set: { status: 'rejected', rejectedAt: new Date(), acceptanceStatus: 'rejected', responseIp: String(ip).slice(0, 80), responseUserAgent: String(userAgent).slice(0, 300) } }, { new: true });
    if (!rejected) return { status: 409, error: 'Proposal response was already recorded' };
    return { status: 200, data: { status: 'rejected' } };
  }
  const normalizedPhone = normalizePhoneNumber(phone);
  if (!normalizedPhone) return { status: 400, error: 'Enter a valid phone number to accept this proposal' };
  const claim = await CaProposal.updateOne({ _id: proposal._id, $or: [
    { status: 'sent', acceptanceStatus: { $in: ['pending', 'failed'] } },
    { status: 'accepted', acceptanceStatus: 'failed' },
    { status: 'accepted', acceptanceStatus: 'processing', acceptanceStartedAt: { $lt: new Date(Date.now() - 5 * 60 * 1000) } },
  ] }, { $set: { status: 'accepted', acceptedAt: proposal.acceptedAt || new Date(), acceptanceStatus: 'processing', acceptanceStartedAt: new Date(), responsePhone: normalizedPhone, responseIp: String(ip).slice(0, 80), responseUserAgent: String(userAgent).slice(0, 300) } });
  if (!claim.modifiedCount) {
    proposal = await CaProposal.findById(proposal._id);
    if (proposal?.status === 'accepted' && proposal.acceptanceStatus === 'completed') return { status: 200, data: { status: 'accepted', clientId: proposal.acceptedClientId, engagementId: proposal.acceptedEngagementId, invoiceId: proposal.acceptedInvoiceId } };
    return { status: 202, data: { status: 'processing' } };
  }
  proposal = await CaProposal.findById(proposal._id);
  try {
    const client = await ensureClient(proposal, normalizedPhone);
    const engagement = await ensureEngagement(proposal, client);
    const invoice = await ensureInvoice(proposal, client, engagement);
    await CaProposal.updateOne({ _id: proposal._id }, { $set: { acceptanceStatus: 'completed' } });
    return { status: 200, data: { status: 'accepted', clientId: client._id, engagementId: engagement._id, invoiceId: invoice._id } };
  } catch (error) {
    await CaProposal.updateOne({ _id: proposal._id, acceptanceStatus: 'processing' }, { $set: { acceptanceStatus: 'failed' } });
    throw error;
  }
};

export const respondToProposal = async ({ token, decision, phone, ip = '', userAgent = '' }) => {
  const hash = hashProposalResponseToken(token);
  const proposal = await CaProposal.findOne({ acceptanceTokenHash: hash });
  if (!proposal) return { status: 404, error: 'Proposal response link is invalid' };
  return respondToProposalRecord({ proposal, decision, phone, ip, userAgent });
};

export const respondToPortalProposal = async ({ owner, client, proposalId, decision, ip = '', userAgent = '' }) => {
  const uniqueEmail = client.email ? await CaClient.countDocuments({ owner, email: client.email, archivedAt: null }) === 1 : false;
  const visibility = [{ acceptedClientId: client._id }];
  if (uniqueEmail) visibility.push({ 'recipient.email': client.email, status: { $in: ['sent', 'rejected', 'expired'] } });
  const proposal = await CaProposal.findOne({ _id: proposalId, owner, $or: visibility });
  if (!proposal) return { status: 404, error: 'Proposal not found' };
  return respondToProposalRecord({ proposal, decision, phone: client.phone, ip, userAgent });
};

export { publicProposal };
