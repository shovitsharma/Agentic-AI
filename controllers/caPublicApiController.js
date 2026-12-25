import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';

const pageInput = (req) => ({ page: Math.max(1, Number(req.query.page) || 1), limit: Math.min(100, Math.max(1, Number(req.query.limit) || 25)) });
const clientScope = (req) => ({ owner: req.caApiKey.owner, archivedAt: null, ...(req.caApiKey.branchId ? { branchId: req.caApiKey.branchId } : {}) });

export const listApiClients = async (req, res) => {
  const { page, limit } = pageInput(req);
  const filter = clientScope(req);
  const [clients, total] = await Promise.all([
    CaClient.find(filter).select('name email phone stage serviceType branchId createdAt updatedAt').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CaClient.countDocuments(filter),
  ]);
  res.json({ success: true, data: { clients, total, page, limit } });
};

export const getApiClient = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Client not found');
  const client = await CaClient.findOne({ _id: req.params.id, ...clientScope(req) }).select('name email phone stage serviceType branchId createdAt updatedAt').lean();
  if (!client) throw new ErrorHandler(404, 'Client not found');
  res.json({ success: true, data: { client } });
};

export const listApiClientDocuments = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Client not found');
  const client = await CaClient.findOne({ _id: req.params.id, ...clientScope(req) }).select('receivedDocs').lean();
  if (!client) throw new ErrorHandler(404, 'Client not found');
  const documents = (client.receivedDocs || []).map(({ _id, docType, filename, status, source, receivedAt, financialYear, version }) => ({ _id, docType, filename, status, source, receivedAt, financialYear, version }));
  res.json({ success: true, data: { documents } });
};

export const listApiInvoices = async (req, res) => {
  const { page, limit } = pageInput(req);
  const scopedClients = await CaClient.find(clientScope(req)).distinct('_id');
  const filter = { owner: req.caApiKey.owner, client: { $in: scopedClients } };
  const [invoices, total] = await Promise.all([
    CaInvoice.find(filter).select('client invoiceNumber status currency subtotalPaise taxPaise totalPaise paidPaise balancePaise issuedAt dueAt createdAt').sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CaInvoice.countDocuments(filter),
  ]);
  res.json({ success: true, data: { invoices, total, page, limit } });
};
