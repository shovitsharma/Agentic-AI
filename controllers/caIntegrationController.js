import crypto from 'node:crypto';
import mongoose from 'mongoose';
import CaApiKey from '../models/CaApiKey.js';
import CaBranch from '../models/CaBranch.js';
import CaWebhookEndpoint, { CA_WEBHOOK_EVENTS } from '../models/CaWebhookEndpoint.js';
import CaWebhookDelivery from '../models/CaWebhookDelivery.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { encryptSecret } from '../utils/vaultCrypto.js';
import { auditCa } from '../services/caAudit.js';
import { validateCaWebhookUrl } from '../services/caWebhooks.js';

export const CA_API_SCOPES = ['clients.read', 'documents.read', 'invoices.read'];

export const listApiKeys = async (req, res) => {
  const keys = await CaApiKey.find({ owner: req.caOwner }).select('-tokenHash').sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: { keys, scopes: CA_API_SCOPES } });
};

export const createApiKey = async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const scopes = [...new Set(Array.isArray(req.body?.scopes) ? req.body.scopes.map(String) : [])];
  if (!name || !scopes.length || scopes.some((scope) => !CA_API_SCOPES.includes(scope))) throw new ErrorHandler(400, 'Enter a name and choose valid API permissions');
  let branchId = null;
  if (req.body?.branchId) {
    if (!mongoose.isValidObjectId(req.body.branchId)) throw new ErrorHandler(400, 'Invalid branch');
    const branch = await CaBranch.findOne({ _id: req.body.branchId, owner: req.caOwner, active: true }).select('_id').lean();
    if (!branch) throw new ErrorHandler(400, 'Choose an active branch in this workspace');
    branchId = branch._id;
  }
  const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= new Date())) throw new ErrorHandler(400, 'Expiry must be a future date');
  const token = `ca_live_${crypto.randomBytes(32).toString('base64url')}`;
  const key = await CaApiKey.create({ owner: req.caOwner, name, scopes, branchId, expiresAt, prefix: token.slice(0, 16), tokenHash: crypto.createHash('sha256').update(token).digest('hex') });
  await auditCa(req, 'api_key.create', 'apiKey', key._id, { name, scopes, branchId });
  res.status(201).json({ success: true, data: { key: { _id: key._id, name, prefix: key.prefix, scopes, branchId, expiresAt }, token } });
};

export const revokeApiKey = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid API key ID');
  const key = await CaApiKey.findOneAndUpdate({ _id: req.params.id, owner: req.caOwner, revokedAt: null }, { $set: { revokedAt: new Date() } }, { new: true });
  if (!key) throw new ErrorHandler(404, 'Active API key not found');
  await auditCa(req, 'api_key.revoke', 'apiKey', key._id, { name: key.name });
  res.json({ success: true, data: { revoked: true } });
};

export const listWebhookEndpoints = async (req, res) => {
  const endpoints = await CaWebhookEndpoint.find({ owner: req.caOwner }).select('-secretEncrypted').sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: { endpoints, events: CA_WEBHOOK_EVENTS } });
};

export const createWebhookEndpoint = async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 80);
  const url = String(req.body?.url || '').trim();
  const events = [...new Set(Array.isArray(req.body?.events) ? req.body.events.map(String) : [])];
  if (!name || !events.length || events.some((event) => !CA_WEBHOOK_EVENTS.includes(event))) throw new ErrorHandler(400, 'Enter a name and choose valid webhook events');
  if (!await validateCaWebhookUrl(url)) throw new ErrorHandler(400, 'Webhook URL must use HTTPS and resolve only to a public address');
  const secret = `whsec_${crypto.randomBytes(32).toString('base64url')}`;
  const endpoint = await CaWebhookEndpoint.create({ owner: req.caOwner, name, url, events, secretEncrypted: encryptSecret(secret) });
  await auditCa(req, 'webhook.create', 'webhook', endpoint._id, { name, url, events });
  res.status(201).json({ success: true, data: { endpoint: { _id: endpoint._id, name, url, events, active: endpoint.active }, secret } });
};

export const deleteWebhookEndpoint = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid webhook ID');
  const endpoint = await CaWebhookEndpoint.findOneAndUpdate({ _id: req.params.id, owner: req.caOwner, active: true }, { $set: { active: false } }, { new: true });
  if (!endpoint) throw new ErrorHandler(404, 'Active webhook not found');
  await auditCa(req, 'webhook.deactivate', 'webhook', endpoint._id, { name: endpoint.name });
  res.json({ success: true, data: { deactivated: true } });
};

export const listWebhookDeliveries = async (req, res) => {
  const deliveries = await CaWebhookDelivery.find({ owner: req.caOwner }).select('endpoint eventId event status attempts responseStatus lastError deliveredAt createdAt').populate('endpoint', 'name url').sort({ createdAt: -1 }).limit(100).lean();
  res.json({ success: true, data: { deliveries } });
};
