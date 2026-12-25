import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import CaReceipt from '../models/CaReceipt.js';
import CaProposal from '../models/CaProposal.js';
import CaLead from '../models/CaLead.js';
import CaTask from '../models/CaTask.js';
import CaPortalSession from '../models/CaPortalSession.js';
import CaNotification from '../models/CaNotification.js';
import CaPrivacyRequest from '../models/CaPrivacyRequest.js';
import CaConsentRecord from '../models/CaConsentRecord.js';
import CaAuditLog from '../models/CaAuditLog.js';
import { createCaDocDownloadUrl, deleteCaDocument, isStorageConfigured } from './caStorage.js';

const exportClient = (client) => {
  const safeClient = client.toObject ? client.toObject() : { ...client };
  for (const doc of safeClient.receivedDocs || []) {
    if (doc.storage) {
      doc.download = doc.storage.publicId ? createCaDocDownloadUrl(doc.storage) : null;
      delete doc.storage.publicId;
    }
    for (const version of doc.versions || []) if (version.storage) {
      version.download = version.storage.publicId ? createCaDocDownloadUrl(version.storage) : null;
      delete version.storage.publicId;
    }
  }
  return safeClient;
};

export const buildCaClientDataExport = async ({ owner, clientId }) => {
  const client = await CaClient.findOne({ _id: clientId, owner }).lean();
  if (!client) return null;
  const emailMatchCount = client.email ? await CaClient.countDocuments({ owner, email: client.email, archivedAt: null }) : 0;
  const [engagements, invoices, receipts, invoiceIds, proposals, leads, tasks, requests, consentRecords] = await Promise.all([
    CaEngagement.find({ owner, client: clientId }).lean(),
    CaInvoice.find({ owner, client: clientId }).lean(),
    CaReceipt.find({ owner, client: clientId }).lean(),
    CaInvoice.find({ owner, client: clientId }).distinct('_id'),
    CaProposal.find({ owner, $or: [{ acceptedClientId: clientId }, ...(emailMatchCount === 1 ? [{ acceptedClientId: null, 'recipient.email': client.email }] : [])] }).lean(),
    CaLead.find({ owner, convertedClientId: clientId }).lean(),
    CaTask.find({ owner, client: clientId }).lean(),
    CaPrivacyRequest.find({ owner, client: clientId }).select('type status requestedBy details resolution createdAt reviewedAt').lean(),
    CaConsentRecord.find({ owner, client: clientId }).lean(),
  ]);
  const payments = await CaInvoicePayment.find({ owner, invoice: { $in: invoiceIds } }).lean();
  const safeClient = exportClient(client);
  return { exportedAt: new Date().toISOString(), client: safeClient, engagements, invoices, receipts, payments: payments.map(({ providerResponse, ...payment }) => payment), proposals, leads, tasks, consentRecords, privacyRequests: requests };
};

export const anonymizeCaClient = async ({ owner, clientId }) => {
  const client = await CaClient.findOne({ _id: clientId, owner });
  if (!client) return null;
  if (client.archivedAt && client.dataConsent?.source === 'privacy-erasure') {
    const [whatsapp, data] = await Promise.all([
      CaConsentRecord.exists({ owner, client: clientId, channel: 'whatsapp', source: 'privacy-erasure' }),
      CaConsentRecord.exists({ owner, client: clientId, channel: 'data_processing', source: 'privacy-erasure' }),
    ]);
    const missing = [];
    if (!whatsapp) missing.push({ owner, client: clientId, channel: 'whatsapp', status: 'opted_out', source: 'privacy-erasure', recordedAt: new Date() });
    if (!data) missing.push({ owner, client: clientId, channel: 'data_processing', status: 'withdrawn', source: 'privacy-erasure', recordedAt: new Date() });
    if (missing.length) await CaConsentRecord.create(missing);
    return { clientId: String(clientId), filesDeleted: 0, financialRecordsRetained: true, alreadyErased: true };
  }
  const oldEmail = String(client.email || '').toLowerCase(); const oldPhone = String(client.phone || '');
  const emailMatchCount = oldEmail ? await CaClient.countDocuments({ owner, email: oldEmail, archivedAt: null }) : 0;
  const storage = (client.receivedDocs || []).flatMap((doc) => [doc.storage, ...(doc.versions || []).map((version) => version.storage)]).filter((item) => item?.publicId);
  if (storage.length && !isStorageConfigured()) throw new Error('Private document storage is not available; retry the request after storage credentials are configured');
  const deletionResults = await Promise.all(storage.map((item) => deleteCaDocument(item)));
  if (deletionResults.some((result) => result?.deleted === false)) throw new Error('One or more private documents could not be deleted; retry the request after storage is available');

  const marker = String(client._id).slice(-10);
  await CaPortalSession.updateMany({ owner, client: clientId, revokedAt: null }, { $set: { revokedAt: new Date() } });
  const invoiceIds = await CaInvoice.find({ owner, client: clientId }).distinct('_id');
  const leadMatch = { owner, convertedClientId: clientId };
  await Promise.all([
    CaNotification.deleteMany({ owner, client: clientId }),
    CaTask.updateMany({ owner, client: clientId }, { $set: { client: null, title: 'Task for erased client', notes: '', checklist: [], archivedAt: new Date() } }),
    CaEngagement.updateMany({ owner, client: clientId }, { $set: { notes: '', docChecklist: [], requiredDocs: [], archivedAt: new Date() } }),
    CaLead.updateMany(leadMatch, { $set: { name: `Erased lead ${marker}`, phone: `erased-${marker}`, email: '', business: '', requirement: '', notes: '', archivedAt: new Date() } }),
    CaInvoice.updateMany({ owner, client: clientId }, { $set: { notes: '', 'items.$[].description': 'Professional services' } }),
    CaInvoicePayment.updateMany({ owner, invoice: { $in: invoiceIds } }, { $unset: { providerResponse: 1 } }),
    CaProposal.updateMany({ owner, $or: [{ acceptedClientId: clientId }, ...(emailMatchCount === 1 && oldEmail ? [{ 'recipient.email': oldEmail }] : [])] }, { $set: { 'recipient.name': `Erased client ${marker}`, 'recipient.phone': '', 'recipient.email': `erased+${marker}@privacy.invalid`, 'recipient.business': '', scope: 'Personal data removed', terms: '', 'items.$[].description': 'Professional services', responsePhone: '', responseIp: '', responseUserAgent: '' } }),
    CaPrivacyRequest.updateMany({ owner, client: clientId }, { $set: { details: '' } }),
    CaAuditLog.updateMany({ owner, entity: 'client', entityId: String(clientId) }, { $set: { metadata: { redacted: true } } }),
  ]);

  client.name = `Erased client ${marker}`;
  client.email = `erased+${marker}@privacy.invalid`;
  client.phone = `erased-${marker}`;
  client.notes = ''; client.specData = {}; client.profile = {};
  client.receivedDocs = []; client.aiConversations = []; client.pendingCall = {};
  client.requiredDocs = []; client.services = []; client.serviceType = '';
  client.whatsappConsent = { status: 'opted_out', at: new Date(), source: 'privacy-erasure', note: '', updatedBy: null };
  client.dataConsent = { status: 'withdrawn', at: new Date(), source: 'privacy-erasure', note: '', updatedBy: null };
  client.reminderConfig.active = false;
  client.archivedAt = new Date(); client.archivedBy = null;
  client.logs = [{ at: new Date(), actor: 'Privacy request', type: 'privacy', text: 'Personal data erased or anonymized; financial records retained under workspace policy' }];
  await client.save();
  await CaConsentRecord.updateMany({ owner, client: clientId }, { $set: { note: '' } });
  await CaConsentRecord.create([
    { owner, client: clientId, channel: 'whatsapp', status: 'opted_out', source: 'privacy-erasure', recordedAt: new Date() },
    { owner, client: clientId, channel: 'data_processing', status: 'withdrawn', source: 'privacy-erasure', recordedAt: new Date() },
  ]);

  return { clientId: String(clientId), filesDeleted: storage.length, financialRecordsRetained: true };
};
