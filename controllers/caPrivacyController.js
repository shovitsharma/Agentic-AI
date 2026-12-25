import mongoose from 'mongoose';
import CaPrivacyRequest from '../models/CaPrivacyRequest.js';
import CaSettings from '../models/CaSettings.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { buildCaClientDataExport, anonymizeCaClient } from '../services/caPrivacy.js';

const exportFor = async (owner, clientId) => {
  const data = await buildCaClientDataExport({ owner, clientId });
  if (!data) throw new ErrorHandler(404, 'Client not found');
  return data;
};

export const getPortalPrivacyInfo = async (req, res) => {
  const settings = await CaSettings.findOne({ owner: req.caPortal.owner }).select('privacyNotice privacyContactEmail retentionDays').lean();
  res.json({ success: true, data: { notice: settings?.privacyNotice || '', contactEmail: settings?.privacyContactEmail || '', retentionDays: settings?.retentionDays || 365 } });
};

export const listPortalPrivacyRequests = async (req, res) => {
  const requests = await CaPrivacyRequest.find({ owner: req.caPortal.owner, client: req.caPortal.client }).select('type status details resolution createdAt reviewedAt').sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: { requests } });
};

export const createPortalPrivacyRequest = async (req, res) => {
  const type = String(req.body?.type || '');
  if (!['export', 'erasure'].includes(type)) throw new ErrorHandler(400, 'Choose export or erasure');
  if (type === 'erasure' && await CaPrivacyRequest.exists({ owner: req.caPortal.owner, client: req.caPortal.client, type, status: { $in: ['requested', 'under_review'] } })) throw new ErrorHandler(409, 'An erasure request is already under review');
  const request = await CaPrivacyRequest.create({ owner: req.caPortal.owner, client: req.caPortal.client, type, requestedBy: 'client_portal', details: String(req.body?.details || '').trim().slice(0, 1000), ...(type === 'export' ? { status: 'completed', reviewedAt: new Date() } : {}) });
  await auditCa({ ...req, caOwner: req.caPortal.owner, user: { name: 'Client portal' } }, `privacy.${type}.request`, 'privacyRequest', request._id, { clientId: req.caPortal.client });
  res.status(201).json({ success: true, data: { request } });
};

export const downloadPortalDataExport = async (req, res) => {
  const data = await exportFor(req.caPortal.owner, req.caPortal.client);
  await auditCa({ ...req, caOwner: req.caPortal.owner, user: { name: 'Client portal' } }, 'privacy.export.download', 'client', req.caPortal.client, {});
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tezcall-client-data-${String(req.caPortal.client).slice(-8)}.json"`);
  res.send(JSON.stringify(data, null, 2));
};

export const listPrivacyRequests = async (req, res) => {
  const filter = { owner: req.caOwner };
  if (req.query.status && ['requested', 'under_review', 'completed', 'rejected'].includes(String(req.query.status))) filter.status = String(req.query.status);
  const requests = await CaPrivacyRequest.find(filter).populate('client', 'name email phone branchId').populate('reviewedBy', 'name email').sort({ createdAt: -1 }).limit(200).lean();
  res.json({ success: true, data: { requests } });
};

export const downloadWorkspaceClientExport = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.clientId)) throw new ErrorHandler(400, 'Invalid client ID');
  const data = await exportFor(req.caOwner, req.params.clientId);
  await auditCa(req, 'privacy.export.download', 'client', req.params.clientId, {});
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tezcall-client-data-${String(req.params.clientId).slice(-8)}.json"`);
  res.send(JSON.stringify(data, null, 2));
};

export const reviewPrivacyRequest = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid privacy request ID');
  const decision = String(req.body?.decision || '');
  if (!['under_review', 'completed', 'rejected'].includes(decision)) throw new ErrorHandler(400, 'Choose a valid request decision');
  const request = await CaPrivacyRequest.findOne({ _id: req.params.id, owner: req.caOwner });
  if (!request) throw new ErrorHandler(404, 'Privacy request not found');
  if (['completed', 'rejected'].includes(request.status)) throw new ErrorHandler(409, 'This privacy request has already been closed');
  if (decision === 'completed' && request.type === 'erasure') {
    const result = await anonymizeCaClient({ owner: req.caOwner, clientId: request.client });
    if (!result) throw new ErrorHandler(404, 'Client not found');
    request.resolution = String(req.body?.resolution || 'Personal data erased or anonymized; financial records retained under workspace retention policy').trim().slice(0, 1000);
  } else request.resolution = String(req.body?.resolution || '').trim().slice(0, 1000);
  request.status = decision; request.reviewedBy = req.user?._id || null; request.reviewedAt = new Date();
  await request.save();
  await auditCa(req, `privacy.${request.type}.${decision}`, 'privacyRequest', request._id, { clientId: request.client, resolution: request.resolution });
  res.json({ success: true, data: { request } });
};
