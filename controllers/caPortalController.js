import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import CaProposal from '../models/CaProposal.js';
import CaReceipt from '../models/CaReceipt.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { normalizeCaProfile } from '../services/caProfile.js';
import { buildLog, docLabel } from '../services/caCore.js';
import { PENDING_STATES, serializeChecklist } from '../services/caChecklist.js';
import { auditCa } from '../services/caAudit.js';
import { notifyCa } from '../services/caNotify.js';
import { uploadCaDocument, createCaDocDownloadUrl } from '../services/caStorage.js';
import { getScopedPortalClient } from '../services/caPortalAuth.js';
import { createCaInvoicePayment, listCaInvoicePayments } from '../services/caInvoicePayments.js';
import { respondToPortalProposal } from '../services/caProposalAcceptance.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const clientFor = async (req) => {
  const client = await getScopedPortalClient({ principal: req.caPortal, clientId: req.params.clientId || '' });
  if (!client) throw new ErrorHandler(404, 'Client account not found');
  return client;
};

const safeDocument = (doc) => ({
  _id: doc._id,
  docType: doc.docType,
  filename: doc.filename,
  cleanName: doc.cleanName,
  status: doc.status,
  source: doc.source,
  engagementId: doc.engagementId,
  financialYear: doc.financialYear,
  version: doc.version,
  versions: (doc.versions || []).map((version) => ({ version: version.version, uploadedAt: version.uploadedAt, note: version.note })),
  receivedAt: doc.receivedAt,
});

const safeInvoice = (invoice) => ({
  _id: invoice._id,
  invoiceNumber: invoice.invoiceNumber,
  financialYear: invoice.financialYear,
  items: invoice.items,
  subtotalPaise: invoice.subtotalPaise,
  discountPaise: invoice.discountPaise,
  taxPaise: invoice.taxPaise,
  totalPaise: invoice.totalPaise,
  paidPaise: invoice.paidPaise,
  outstandingPaise: Math.max(0, invoice.totalPaise - invoice.paidPaise),
  status: invoice.status,
  issuedAt: invoice.issuedAt,
  sentAt: invoice.sentAt,
  dueAt: invoice.dueAt,
  notes: invoice.notes,
});

export const getPortalProfile = async (req, res) => {
  const client = await clientFor(req);
  res.json({ success: true, data: { profile: { name: client.name, email: client.email, phone: client.phone, businessName: client.specData?.businessName || '', profile: client.profile } } });
};

export const updatePortalProfile = async (req, res) => {
  const client = await clientFor(req);
  const body = req.body?.profile || req.body || {};
  if (Object.keys(body).some((key) => !['addresses', 'contacts'].includes(key))) throw new ErrorHandler(400, 'Only contact details and addresses can be updated from the portal');
  const normalized = normalizeCaProfile(body, client.profile?.toObject?.() || client.profile || {});
  if (!normalized.ok) throw new ErrorHandler(400, normalized.error);
  client.profile = normalized.profile;
  await client.save();
  res.json({ success: true, data: { profile: { name: client.name, email: client.email, phone: client.phone, profile: client.profile } } });
};

export const listPortalDocuments = async (req, res) => {
  const client = await clientFor(req);
  res.json({ success: true, data: { documents: (client.receivedDocs || []).map(safeDocument) } });
};

export const uploadPortalDocument = async (req, res) => {
  const client = await clientFor(req);
  if (!req.file) throw new ErrorHandler(400, 'Choose a PDF, image, Word, Excel, CSV, or text file');
  const engagementId = validId(req.body?.engagementId);
  const engagement = await CaEngagement.findOne({ _id: engagementId, owner: req.caPortal.owner, client: client._id, archivedAt: null });
  if (!engagement) throw new ErrorHandler(404, 'Engagement not found');
  const docType = String(req.body?.docType || '').trim().toUpperCase().slice(0, 80);
  const checklistItem = engagement.docChecklist.find((entry) => entry.docType === docType);
  const allowed = engagement.requiredDocs.includes(docType) || Boolean(checklistItem && checklistItem.status !== 'waived');
  if (!allowed || checklistItem?.status === 'waived') throw new ErrorHandler(400, 'This document was not requested for the selected engagement');
  const storage = await uploadCaDocument(req.file.buffer, req.file, { ownerId: req.caPortal.owner, clientId: client._id });
  const existing = client.receivedDocs.find((doc) => doc.docType === docType && String(doc.engagementId || '') === String(engagement._id));
  if (existing) {
    if (existing.storage?.publicId) existing.versions.push({ version: existing.version || 1, storage: existing.storage.toObject?.() || existing.storage, uploadedBy: null, uploadedAt: existing.receivedAt || new Date() });
    existing.filename = storage.originalName;
    existing.cleanName = '';
    existing.status = 'received';
    existing.source = 'portal';
    existing.storage = storage;
    existing.version = (existing.version || 1) + 1;
    existing.uploadedBy = null;
    existing.engagementId = engagement._id;
    existing.financialYear = engagement.financialYear;
    existing.receivedAt = new Date();
  } else {
    client.receivedDocs.push({ docType, filename: storage.originalName, status: 'received', source: 'portal', engagementId: engagement._id, financialYear: engagement.financialYear, version: 1, storage, receivedAt: new Date() });
  }
  client.logs.push(buildLog('Client portal', 'document', `Uploaded ${docLabel(docType)}${existing ? ` (v${existing.version})` : ''}`));
  await client.save();
  const version = existing?.version || 1;
  await auditCa({ ...req, caOwner: req.caPortal.owner, user: { name: 'Client portal' } }, 'document.upload', 'client', client._id, { docType, version, engagementId: engagement._id, mimeType: storage.mimeType, bytes: storage.bytes });
  await notifyCa({ owner: req.caPortal.owner, recipient: engagement.assignedEmployeeId || req.caPortal.owner, actor: null, client: client._id, engagementId: engagement._id, type: 'document.upload', message: `New ${docLabel(docType)} uploaded by ${client.name}`, link: `/dashboard/ca/clients/${client._id}`, dedupeKey: `portal-doc:${client._id}:${engagement._id}:${docType}:${version}` });
  res.status(201).json({ success: true, data: { document: safeDocument(existing || client.receivedDocs.at(-1)) } });
};

export const downloadPortalDocument = async (req, res) => {
  const client = await clientFor(req);
  const doc = client.receivedDocs.id(validId(req.params.docId));
  if (!doc) throw new ErrorHandler(404, 'Document not found');
  const requestedVersion = Number(req.query.version) || 0;
  const target = requestedVersion > 0 ? doc.versions.find((entry) => Number(entry.version) === requestedVersion)?.storage : doc.storage;
  if (!target?.publicId) throw new ErrorHandler(404, 'No file is stored for this document version');
  res.json({ success: true, data: { ...createCaDocDownloadUrl(target), inlineUrl: createCaDocDownloadUrl(target, { inline: true }).url, version: requestedVersion || doc.version || 1 } });
};

export const listPortalRequests = async (req, res) => {
  const client = await clientFor(req);
  const engagements = await CaEngagement.find({ owner: req.caPortal.owner, client: client._id, archivedAt: null }).sort({ createdAt: -1 }).lean();
  const requests = engagements.flatMap((engagement) => serializeChecklist(engagement.docChecklist || [], client.receivedDocs || [])
    .filter((entry) => PENDING_STATES.includes(entry.status))
    .map((entry) => ({ engagementId: engagement._id, service: engagement.service, financialYear: engagement.financialYear, ...entry })));
  res.json({ success: true, data: { requests } });
};

export const listPortalInvoices = async (req, res) => {
  const client = await clientFor(req);
  const invoices = await CaInvoice.find({ owner: req.caPortal.owner, client: client._id, status: { $nin: ['draft', 'cancelled'] } }).sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: { invoices: invoices.map(safeInvoice) } });
};

export const getPortalInvoice = async (req, res) => {
  const client = await clientFor(req);
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caPortal.owner, client: client._id, status: { $nin: ['draft', 'cancelled'] } }).lean();
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  res.json({ success: true, data: { invoice: safeInvoice(invoice) } });
};

export const listPortalPayments = async (req, res) => {
  const client = await clientFor(req);
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caPortal.owner, client: client._id, status: { $nin: ['draft', 'cancelled'] } }).select('_id').lean();
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  const payments = await listCaInvoicePayments({ owner: req.caPortal.owner, invoiceId: invoice._id });
  res.json({ success: true, data: { payments: payments.map((payment) => ({ _id: payment._id, mode: payment.mode, resourceUrl: payment.resourceUrl, amountPaise: payment.amountPaise, paidPaise: payment.paidPaise, refundedPaise: payment.refundedPaise, status: payment.status, createdAt: payment.createdAt })) } });
};

export const listPortalReceipts = async (req, res) => {
  const client = await clientFor(req);
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caPortal.owner, client: client._id, status: { $nin: ['draft', 'cancelled'] } }).select('_id').lean();
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  const receipts = await CaReceipt.find({ owner: req.caPortal.owner, client: client._id, invoice: invoice._id }).sort({ paidAt: -1 }).lean();
  res.json({ success: true, data: { receipts: receipts.map((receipt) => ({ _id: receipt._id, receiptNumber: receipt.receiptNumber, amountPaise: receipt.amountPaise, refundedPaise: receipt.refundedPaise, paidAt: receipt.paidAt, status: receipt.status })) } });
};

export const createPortalPaymentOption = async (req, res) => {
  const client = await clientFor(req);
  const invoiceId = validId(req.params.id);
  if (!await CaInvoice.exists({ _id: invoiceId, owner: req.caPortal.owner, client: client._id, status: { $nin: ['draft', 'cancelled'] } })) throw new ErrorHandler(404, 'Invoice not found');
  const result = await createCaInvoicePayment({ owner: req.caPortal.owner, invoiceId, mode: req.body?.mode, amountPaise: req.body?.amountPaise, requestKey: req.body?.requestKey });
  res.status(result.reused ? 200 : 201).json({ success: true, data: { payment: { _id: result.payment._id, mode: result.payment.mode, providerOrderId: result.payment.providerOrderId, providerLinkId: result.payment.providerLinkId, providerQrCodeId: result.payment.providerQrCodeId, resourceUrl: result.payment.resourceUrl, amountPaise: result.payment.amountPaise, status: result.payment.status }, keyId: result.keyId } });
};

export const listPortalProposals = async (req, res) => {
  const client = await clientFor(req);
  const matchingEmailClients = client.email ? await CaClient.countDocuments({ owner: req.caPortal.owner, email: client.email, archivedAt: null }) : 0;
  const visibility = [{ acceptedClientId: client._id }];
  if (matchingEmailClients === 1) visibility.push({ 'recipient.email': client.email, status: { $in: ['sent', 'rejected', 'expired'] } });
  const proposals = await CaProposal.find({ owner: req.caPortal.owner, $or: visibility }).sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: { proposals: proposals.map((proposal) => ({ _id: proposal._id, proposalNumber: proposal.proposalNumber, financialYear: proposal.financialYear, service: proposal.service, scope: proposal.scope, terms: proposal.terms, items: proposal.items, subtotalPaise: proposal.subtotalPaise, taxPaise: proposal.taxPaise, totalPaise: proposal.totalPaise, status: proposal.status, expiresAt: proposal.expiresAt, acceptedAt: proposal.acceptedAt, rejectedAt: proposal.rejectedAt })) } });
};

export const respondPortalProposal = async (req, res) => {
  const client = await clientFor(req);
  const result = await respondToPortalProposal({ owner: req.caPortal.owner, client, proposalId: validId(req.params.id), decision: req.body?.decision, ip: req.ip, userAgent: req.get('user-agent') || '' });
  if (result.error) throw new ErrorHandler(result.status, result.error);
  res.status(result.status).json({ success: true, data: result.data });
};

export const listPortalNotifications = async (req, res) => {
  const client = await clientFor(req);
  const [engagements, invoices, matchingEmailClients] = await Promise.all([
    CaEngagement.find({ owner: req.caPortal.owner, client: client._id, archivedAt: null }).select('service financialYear docChecklist').lean(),
    CaInvoice.find({ owner: req.caPortal.owner, client: client._id, status: { $nin: ['draft', 'cancelled', 'paid'] } }).select('invoiceNumber totalPaise paidPaise dueAt status').lean(),
    client.email ? CaClient.countDocuments({ owner: req.caPortal.owner, email: client.email, archivedAt: null }) : 0,
  ]);
  const proposals = matchingEmailClients === 1
    ? await CaProposal.find({ owner: req.caPortal.owner, 'recipient.email': client.email, status: 'sent' }).select('proposalNumber service expiresAt').lean()
    : [];
  const notifications = [
    ...engagements.flatMap((engagement) => serializeChecklist(engagement.docChecklist || [], client.receivedDocs || []).filter((entry) => PENDING_STATES.includes(entry.status)).map((entry) => ({ id: `request:${engagement._id}:${entry.docType}`, type: 'document_request', message: `${docLabel(entry.docType)} is requested for ${engagement.service}`, createdAt: entry.requestedAt || null, link: '/portal/requests' }))),
    ...invoices.filter((invoice) => invoice.totalPaise > invoice.paidPaise).map((invoice) => ({ id: `invoice:${invoice._id}`, type: 'invoice_due', message: `${invoice.invoiceNumber} has an outstanding balance`, dueAt: invoice.dueAt, link: '/portal/invoices' })),
    ...proposals.map((proposal) => ({ id: `proposal:${proposal._id}`, type: 'proposal_response', message: `Please review proposal ${proposal.proposalNumber} for ${proposal.service}`, expiresAt: proposal.expiresAt, link: '/portal/proposals' })),
  ];
  res.json({ success: true, data: { notifications } });
};
