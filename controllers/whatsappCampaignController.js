import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppCampaign from '../models/WhatsAppCampaign.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppGroup from '../models/WhatsAppGroup.js';
import WhatsAppMedia from '../models/WhatsAppMedia.js';
import { countTemplateVars } from '../utils/whatsappSend.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import User from '../models/User.js';
import { whatsappCampaignQueue } from '../config/queue.js';
import { normalizePhoneNumber } from '../utils/phone.js';

const scope = (req) => ({ workspaceId: req.workspaceId || req.user._id, isDeleted: { $ne: true } });
const pageArgs = (req) => {
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  return { page, limit, skip: (page - 1) * limit };
};
const enrich = (campaign) => ({
  ...campaign,
  id: campaign._id,
  total: campaign.stats?.total || 0,
  sent: campaign.stats?.sent || 0,
  delivered: campaign.stats?.delivered || 0,
  read: campaign.stats?.read || 0,
  failed: campaign.stats?.failed || 0,
  replies: campaign.stats?.replies || 0,
  metrics: campaign.stats || { total: 0, sent: 0, delivered: 0, read: 0, failed: 0, replies: 0 },
});
const mutableFields = ['name', 'type', 'message_type', 'message', 'mediaId', 'mediaType', 'mediaCaption', 'templateName', 'languageCode', 'components', 'contactLists', 'contactIds', 'segmentFilters', 'retryConfig', 'retryConfiguration', 'tagActions', 'distribution', 'distributionType', 'agents', 'autoReply', 'scheduledAt'];
const validateAudience = async (req, values) => {
  if (values.contactIds === undefined && values.contactLists === undefined) return;
  if (!(Array.isArray(values.contactIds) && values.contactIds.length) && !(Array.isArray(values.contactLists) && values.contactLists.length)) throw new ErrorHandler(400, 'Select at least one group or one contact');
  if (values.contactIds !== undefined) {
    if (!Array.isArray(values.contactIds) || values.contactIds.some((id) => !mongoose.isValidObjectId(id))) throw new ErrorHandler(400, 'Contact IDs are invalid');
    const count = await WhatsAppContact.countDocuments({ workspaceId: req.workspaceId || req.user._id, _id: { $in: values.contactIds } });
    if (count !== values.contactIds.length) throw new ErrorHandler(400, 'One or more contacts do not belong to this workspace');
  }
  if (values.contactLists !== undefined) {
    if (!Array.isArray(values.contactLists) || values.contactLists.some((id) => !mongoose.isValidObjectId(id))) throw new ErrorHandler(400, 'Group IDs are invalid');
    const groups = await WhatsAppGroup.countDocuments({ workspaceId: req.workspaceId || req.user._id, _id: { $in: values.contactLists } });
    if (groups !== values.contactLists.length) throw new ErrorHandler(400, 'One or more groups do not belong to this workspace');
  }
};
const validateMedia = async (req, values) => {
  if (!values.mediaId) return;
  if (!['image', 'video', 'audio', 'document'].includes(String(values.mediaType || ''))) throw new ErrorHandler(400, 'A valid media type is required');
  if (!(await WhatsAppMedia.exists({ workspaceId: req.workspaceId || req.user._id, mediaId: String(values.mediaId) }))) throw new ErrorHandler(403, 'Media does not belong to this workspace');
};
const validateContent = async (connection, values) => {
  const kind = String(values.message_type || 'template');
  if (kind === 'template') {
    const name = String(values.templateName || '').trim(); const language = String(values.languageCode || 'en_US').trim();
    if (!name) throw new ErrorHandler(400, 'An approved template is required for template campaigns');
    const approved = await WhatsAppTemplate.findOne({ workspaceId: connection.workspaceId, wabaId: connection.wabaId, name, language, status: 'APPROVED' }).lean();
    if (!approved) throw new ErrorHandler(400, 'The selected template is not approved for this WhatsApp account');
    const body = Array.isArray(approved.components) ? approved.components.find((component) => String(component?.type || '').toUpperCase() === 'BODY') : null;
    const required = countTemplateVars(body?.text);
    const supplied = Array.isArray(values.components) ? values.components.find((component) => String(component?.type || '').toLowerCase() === 'body')?.parameters?.length || 0 : String(values.message || '').split(',').map((value) => value.trim()).filter(Boolean).length;
    if (required && supplied < required) throw new ErrorHandler(400, `Template requires ${required} body variable${required === 1 ? '' : 's'}`);
  } else if (!String(values.message || '').trim() && !values.mediaId && !values.segmentFilters?.flowId) throw new ErrorHandler(400, 'Campaign message, media, or a published flow is required');
};

export const listCampaigns = ErrorWrapper(async (req, res) => {
  const { page, limit, skip } = pageArgs(req);
  const filter = scope(req);
  if (req.query.search) filter.name = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (req.query.type) filter.type = req.query.type;
  if (req.query.status) filter.status = req.query.status;
  const [items, total] = await Promise.all([
    WhatsAppCampaign.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    WhatsAppCampaign.countDocuments(filter),
  ]);
  res.json({ success: true, data: { campaigns: items.map(enrich), total, page, totalPages: Math.ceil(total / limit) } });
});

export const getCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const item = await WhatsAppCampaign.findOne({ ...scope(req), _id: req.params.id }).lean();
  if (!item) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  res.json({ success: true, data: enrich(item) });
});

export const createCampaign = ErrorWrapper(async (req, res) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, status: 'connected' }).lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  const name = String(req.body?.name || req.body?.campaignName || '').trim();
  if (!name) throw new ErrorHandler(400, 'Campaign name is required');
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim().slice(0, 200);
  if (idempotencyKey) { const existing = await WhatsAppCampaign.findOne({ workspaceId: req.workspaceId || req.user._id, idempotencyKey }).lean(); if (existing) return res.status(200).json({ success: true, data: enrich(existing), duplicate: true }); }
  const values = Object.fromEntries(mutableFields.filter((field) => req.body?.[field] !== undefined).map((field) => [field, req.body[field]]));
  await validateAudience(req, values);
  await validateMedia(req, values);
  let item; try { item = await WhatsAppCampaign.create({ ...values, name, ...(idempotencyKey ? { idempotencyKey } : {}), whatsappPhoneNumberId: connection.phoneNumberId, workspaceId: req.workspaceId || req.user._id, createdBy: req.user._id }); } catch (error) { if (error?.code !== 11000 || !idempotencyKey) throw error; item = await WhatsAppCampaign.findOne({ workspaceId: req.workspaceId || req.user._id, idempotencyKey }); }
  res.status(201).json({ success: true, data: enrich(item.toObject()) });
});

export const sendBulkMessages = ErrorWrapper(async (req, res) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, status: 'connected' }).lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  const recipients = Array.isArray(req.body?.recipients) ? req.body.recipients : [];
  const message = String(req.body?.message || '').trim();
  if (!recipients.length || !message) throw new ErrorHandler(400, 'Recipients and message are required');
  if (recipients.length > 10000) throw new ErrorHandler(400, 'A bulk request cannot exceed 10,000 recipients');
  const sender = await User.findById(req.user._id).select('defaultCountryCode').lean();
  const defaultCountryCode = sender?.defaultCountryCode || '91';
  const normalized = new Map();
  for (const recipient of recipients) {
    const rawPhone = typeof recipient === 'string' ? recipient : recipient?.phone;
    const phone = normalizePhoneNumber(rawPhone, defaultCountryCode);
    if (!phone) throw new ErrorHandler(400, `Invalid recipient phone: ${rawPhone || 'missing'}`);
    normalized.set(phone, typeof recipient === 'object' && recipient?.name ? String(recipient.name).trim() : '');
  }
  const workspaceId = req.workspaceId || req.user._id;
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim().slice(0, 200);
  if (idempotencyKey) { const existing = await WhatsAppCampaign.findOne({ workspaceId, idempotencyKey }).lean(); if (existing) return res.status(200).json({ success: true, data: enrich(existing), duplicate: true }); }
  await WhatsAppContact.bulkWrite([...normalized.entries()].map(([phone, name]) => ({ updateOne: { filter: { workspaceId, phone }, update: { $set: { ...(name ? { name } : {}), source: 'bulk' }, $setOnInsert: { workspaceId, phone } }, upsert: true } })));
  const contacts = await WhatsAppContact.find({ workspaceId, phone: { $in: [...normalized.keys()] } }).select('_id').lean();
  let campaign;
  try {
    campaign = await WhatsAppCampaign.create({ workspaceId, createdBy: req.user._id, ...(idempotencyKey ? { idempotencyKey } : {}), whatsappPhoneNumberId: connection.phoneNumberId, name: String(req.body?.name || `Bulk WhatsApp send ${new Date().toISOString().slice(0, 10)}`).trim(), message_type: 'text', message, contactIds: contacts.map((contact) => contact._id), status: 'Draft' });
  } catch (error) {
    if (error?.code !== 11000 || !idempotencyKey) throw error;
    const existing = await WhatsAppCampaign.findOne({ workspaceId, idempotencyKey }).lean();
    if (!existing) throw error;
    return res.status(200).json({ success: true, data: enrich(existing), duplicate: true });
  }
  const item = await WhatsAppCampaign.findById(campaign._id).lean();
  const published = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: campaign._id, status: 'Draft' }, { $set: { status: 'Queued' } }, { new: true }).lean();
  try { await whatsappCampaignQueue.add('sendCampaign', { campaignId: campaign._id.toString(), workspaceId: (req.workspaceId || req.user._id).toString() }, { jobId: `whatsapp-bulk-${campaign._id}` }); } catch (error) { await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: req.workspaceId || req.user._id }, { $set: { status: 'Draft', lastError: error.message } }); throw error; }
  res.status(202).json({ success: true, data: enrich(published || item) });
});

export const updateCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const values = Object.fromEntries(mutableFields.filter((field) => req.body?.[field] !== undefined).map((field) => [field, req.body[field]]));
  await validateAudience(req, values);
  await validateMedia(req, values);
  const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, status: 'connected' }).lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  const existing = await WhatsAppCampaign.findOne({ ...scope(req), _id: req.params.id }).lean();
  if (!existing) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  if (['message_type', 'templateName', 'languageCode', 'message', 'mediaId', 'segmentFilters'].some((field) => values[field] !== undefined)) await validateContent(connection, { ...existing, ...values });
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: req.params.id }, { $set: values }, { new: true, runValidators: true }).lean();
  if (!item) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  res.json({ success: true, data: enrich(item) });
});

export const deleteCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: req.params.id }, { $set: { isDeleted: true } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  res.json({ success: true, data: { deleted: true, id: item._id } });
});

export const duplicateCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const source = await WhatsAppCampaign.findOne({ ...scope(req), _id: req.params.id }).lean();
  if (!source) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const { _id, createdAt, updatedAt, ...copy } = source;
  const item = await WhatsAppCampaign.create({ ...copy, name: `${source.name} (Copy)`, status: 'Draft', scheduledAt: null, stats: undefined, lastError: '', createdBy: req.user._id, workspaceId: req.workspaceId || req.user._id });
  res.status(201).json({ success: true, data: enrich(item.toObject()) });
});

export const publishCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const scheduledAt = req.body?.scheduledAt || null;
  if (scheduledAt && Number.isNaN(new Date(scheduledAt).getTime())) throw new ErrorHandler(400, 'Scheduled date is invalid');
  if (scheduledAt && new Date(scheduledAt).getTime() <= Date.now()) throw new ErrorHandler(400, 'Scheduled date must be in the future');
  const draft = await WhatsAppCampaign.findOne({ ...scope(req), _id: req.params.id, status: 'Draft' }).lean();
  if (!draft) throw new ErrorHandler(404, 'Draft campaign not found');
  const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, phoneNumberId: draft.whatsappPhoneNumberId, status: 'connected' }).lean();
  if (!connection) throw new ErrorHandler(409, 'WhatsApp account is not connected for this campaign');
  await validateAudience(req, draft); await validateMedia(req, draft); await validateContent(connection, draft);
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: draft._id, status: 'Draft' }, { $set: { status: scheduledAt ? 'Scheduled' : 'Queued', scheduledAt } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(409, 'Campaign was changed before publishing; refresh and try again');
  const delay = scheduledAt ? Math.max(new Date(scheduledAt).getTime() - Date.now(), 0) : 0;
  try {
    await whatsappCampaignQueue.add('sendCampaign', { campaignId: item._id.toString(), workspaceId: (req.workspaceId || req.user._id).toString() }, { delay, jobId: `whatsapp-campaign-${item._id}-${Date.now()}` });
  } catch (error) {
    await WhatsAppCampaign.updateOne({ _id: item._id, status: scheduledAt ? 'Scheduled' : 'Queued' }, { $set: { status: 'Draft', scheduledAt: null, lastError: error.message, lastErrorAt: new Date() } });
    throw error;
  }
  res.json({ success: true, data: enrich(item) });
});

// Legacy clients post to /campaigns/start instead of creating a draft and
// publishing it separately. Accept an existing draft and use the same
// validation/queue path as the canonical publish endpoint.
export const startCampaign = ErrorWrapper(async (req, res) => {
  const id = req.body?.campaignId || req.body?.campaign_id || req.body?.id;
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'A valid campaignId is required');
  const draft = await WhatsAppCampaign.findOne({ ...scope(req), _id: id, status: 'Draft' }).lean();
  if (!draft) throw new ErrorHandler(404, 'Draft campaign not found');
  const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, phoneNumberId: draft.whatsappPhoneNumberId, status: 'connected' }).lean();
  if (!connection) throw new ErrorHandler(409, 'WhatsApp account is not connected for this campaign');
  await validateAudience(req, draft); await validateMedia(req, draft); await validateContent(connection, draft);
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: id, status: 'Draft' }, { $set: { status: 'Queued', scheduledAt: null } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(409, 'Campaign was changed before it could start');
  try { await whatsappCampaignQueue.add('sendCampaign', { campaignId: String(item._id), workspaceId: String(req.workspaceId || req.user._id) }, { jobId: `whatsapp-campaign-${item._id}-${Date.now()}` }); }
  catch (error) { await WhatsAppCampaign.updateOne({ _id: id, workspaceId: req.workspaceId || req.user._id, status: 'Queued' }, { $set: { status: 'Draft', lastError: error.message } }); throw error; }
  res.status(202).json({ success: true, data: enrich(item) });
});
export const pauseCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: req.params.id, status: { $in: ['Scheduled', 'Queued', 'Processing'] } }, { $set: { status: 'Paused', lastError: 'Paused by workspace user', lastErrorAt: new Date() } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Active campaign not found');
  res.json({ success: true, data: enrich(item) });
});
export const resumeCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: req.params.id, status: 'Paused' }, { $set: { status: 'Queued', lastError: '' } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Paused campaign not found');
  try {
    await whatsappCampaignQueue.add('sendCampaign', { campaignId: item._id.toString(), workspaceId: (req.workspaceId || req.user._id).toString() }, { jobId: `whatsapp-campaign-${item._id}-resume-${Date.now()}` });
  } catch (error) {
    await WhatsAppCampaign.updateOne({ _id: item._id, workspaceId: req.workspaceId || req.user._id, status: 'Queued' }, { $set: { status: 'Paused', lastError: error.message, lastErrorAt: new Date() } });
    throw error;
  }
  res.json({ success: true, data: enrich(item) });
});
export const retryCampaign = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const workspaceId = req.workspaceId || req.user._id;
  const item = await WhatsAppCampaign.findOneAndUpdate({ ...scope(req), _id: req.params.id, status: 'Failed' }, { $set: { status: 'Queued', lastError: '', lastErrorAt: null } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Failed campaign not found');
  try {
    await whatsappCampaignQueue.add('sendCampaign', { campaignId: String(item._id), workspaceId: String(workspaceId), retry: true }, { jobId: `whatsapp-campaign-${item._id}-retry-${Date.now()}` });
  } catch (error) {
    await WhatsAppCampaign.updateOne({ _id: item._id, workspaceId, status: 'Queued' }, { $set: { status: 'Failed', lastError: error.message, lastErrorAt: new Date() } });
    throw error;
  }
  res.status(202).json({ success: true, data: enrich(item) });
});

export const getCampaignMetrics = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  const item = await WhatsAppCampaign.findOne({ ...scope(req), _id: req.params.id }).select('stats').lean();
  if (!item) throw new ErrorHandler(404, 'WhatsApp Campaign not found');
  res.json({ success: true, data: item.stats });
});

export const getWhatsAppAnalytics = ErrorWrapper(async (req, res) => {
  const [summary] = await WhatsAppCampaign.aggregate([
    { $match: { workspaceId: req.workspaceId || req.user._id, isDeleted: { $ne: true } } },
    { $group: { _id: null, campaigns: { $sum: 1 }, total: { $sum: '$stats.total' }, sent: { $sum: '$stats.sent' }, delivered: { $sum: '$stats.delivered' }, read: { $sum: '$stats.read' }, failed: { $sum: '$stats.failed' }, replies: { $sum: '$stats.replies' } } },
    { $project: { _id: 0, campaigns: 1, total: 1, sent: 1, delivered: 1, read: 1, failed: 1, replies: 1 } },
  ]);
  res.json({ success: true, data: summary || { campaigns: 0, total: 0, sent: 0, delivered: 0, read: 0, failed: 0, replies: 0 } });
});
