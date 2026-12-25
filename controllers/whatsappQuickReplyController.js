import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppQuickReply from '../models/WhatsAppQuickReply.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';

const scope = (req) => ({ workspaceId: req.workspaceId || req.user._id });
const clean = (value) => String(value || '').trim();
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const listQuickReplies = ErrorWrapper(async (req, res) => {
  const filter = scope(req);
  if (req.query.category) filter.category = clean(req.query.category);
  if (req.query.search) {
    const expression = new RegExp(clean(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ shortcut: expression }, { title: expression }, { content: expression }];
  }
  const items = await WhatsAppQuickReply.find(filter).sort({ updatedAt: -1 }).lean();
  res.json({ success: true, data: { quickReplies: items.map((item) => ({ ...item, id: item._id })), items } });
});

export const createQuickReply = ErrorWrapper(async (req, res) => {
  const shortcut = clean(req.body?.shortcut).replace(/^\//, '').toLowerCase();
  const title = clean(req.body?.title || req.body?.name);
  const content = clean(req.body?.content || req.body?.message || req.body?.text);
  if (!shortcut || !title || !content) throw new ErrorHandler(400, 'Shortcut, title, and content are required');
  if (!/^[a-z0-9][a-z0-9_-]{0,49}$/.test(shortcut)) throw new ErrorHandler(400, 'Shortcut may contain letters, numbers, hyphens, and underscores');
  try {
    const item = await WhatsAppQuickReply.create({ ...scope(req), shortcut, title, content, category: clean(req.body?.category) || 'General' });
    res.status(201).json({ success: true, data: { ...item.toObject(), id: item._id } });
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'That shortcut already exists');
    throw error;
  }
});

export const updateQuickReply = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Quick reply not found');
  const update = {};
  if (req.body?.shortcut !== undefined) update.shortcut = clean(req.body.shortcut).replace(/^\//, '').toLowerCase();
  if (req.body?.title !== undefined || req.body?.name !== undefined) update.title = clean(req.body.title || req.body.name);
  if (req.body?.content !== undefined || req.body?.message !== undefined || req.body?.text !== undefined) update.content = clean(req.body.content || req.body.message || req.body.text);
  if (req.body?.category !== undefined) update.category = clean(req.body.category) || 'General';
  if (update.shortcut !== undefined && !/^[a-z0-9][a-z0-9_-]{0,49}$/.test(update.shortcut)) throw new ErrorHandler(400, 'Shortcut is invalid');
  const item = await WhatsAppQuickReply.findOneAndUpdate({ ...scope(req), _id: req.params.id }, { $set: update }, { new: true, runValidators: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Quick reply not found');
  res.json({ success: true, data: { ...item, id: item._id } });
});

export const deleteQuickReply = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Quick reply not found');
  const item = await WhatsAppQuickReply.findOneAndDelete({ ...scope(req), _id: req.params.id }).lean();
  if (!item) throw new ErrorHandler(404, 'Quick reply not found');
  res.json({ success: true, data: { deleted: true, id: item._id } });
});

export const trackQuickReplyUse = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Quick reply not found');
  const item = await WhatsAppQuickReply.findOneAndUpdate({ ...scope(req), _id: req.params.id }, { $inc: { usageCount: 1 } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Quick reply not found');
  res.json({ success: true, data: item });
});

export const suggestQuickReplies = ErrorWrapper(async (req, res) => {
  const query = clean(req.query.q || req.query.search);
  const filter = scope(req);
  if (query) { const expression = new RegExp(escapeRegex(query), 'i'); filter.$or = [{ shortcut: expression }, { title: expression }, { content: expression }]; }
  const items = await WhatsAppQuickReply.find(filter).sort({ usageCount: -1, updatedAt: -1 }).limit(10).lean();
  res.json({ success: true, data: items });
});

export const recommendQuickReplies = ErrorWrapper(async (req, res) => {
  const conversationId = clean(req.query.conversationId);
  if (!mongoose.isValidObjectId(conversationId)) throw new ErrorHandler(400, 'conversationId is required');
  const workspaceId = req.workspaceId || req.user._id;
  const inbound = await WhatsAppMessage.findOne({ workspaceId, conversationId, direction: 'inbound' }).sort({ createdAt: -1 }).select('text createdAt').lean();
  if (!inbound?.text) return res.json({ success: true, data: [] });
  if (await WhatsAppMessage.exists({ workspaceId, conversationId, direction: 'outbound', createdAt: { $gt: inbound.createdAt } })) return res.json({ success: true, data: [] });
  const escaped = clean(inbound.text).split(/\s+/).filter((word) => word.length > 2).slice(0, 12).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!escaped.length) return res.json({ success: true, data: [] });
  const expression = new RegExp(escaped.join('|'), 'i');
  const items = await WhatsAppQuickReply.find({ ...scope(req), $or: [{ shortcut: expression }, { title: expression }, { content: expression }] }).sort({ usageCount: -1, updatedAt: -1 }).limit(5).lean();
  res.json({ success: true, data: items });
});
