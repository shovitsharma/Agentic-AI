import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppCampaign from '../models/WhatsAppCampaign.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppFlowLog from '../models/WhatsAppFlowLog.js';
import WhatsAppAuditEvent from '../models/WhatsAppAuditEvent.js';
import { decryptSecret } from '../utils/vaultCrypto.js';

const workspace = (req) => {
  const id = req.workspaceId || req.user._id;
  return mongoose.isValidObjectId(id) ? new mongoose.Types.ObjectId(String(id)) : id;
};
const dateRange = (req) => { const end = req.query.endDate ? new Date(String(req.query.endDate)) : new Date(); const start = req.query.startDate ? new Date(String(req.query.startDate)) : new Date(end.getTime() - 30 * 86400000); if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new ErrorHandler(400, 'Analytics date range is invalid'); return { $gte: start, $lte: end }; };
const messageMatch = (req) => ({ workspaceId: workspace(req), direction: 'outbound', createdAt: dateRange(req) });

export const getOverview = ErrorWrapper(async (req, res) => { const range = dateRange(req); const [messages, totalMessages, contacts, conversations, campaigns] = await Promise.all([WhatsAppMessage.aggregate([{ $match: { workspaceId: workspace(req), direction: 'outbound', createdAt: range } }, { $group: { _id: '$status', count: { $sum: 1 } } }]), WhatsAppMessage.countDocuments({ workspaceId: workspace(req), createdAt: range }), WhatsAppContact.countDocuments({ workspaceId: workspace(req) }), WhatsAppConversation.countDocuments({ workspaceId: workspace(req) }), WhatsAppCampaign.countDocuments({ workspaceId: workspace(req), isDeleted: { $ne: true } })]); const totals = Object.fromEntries(messages.map((row) => [row._id, row.count])); res.json({ success: true, data: { messages: totalMessages, sent: (totals.sent || 0) + (totals.delivered || 0) + (totals.read || 0), delivered: (totals.delivered || 0) + (totals.read || 0), read: totals.read || 0, failed: (totals.failed || 0) + (totals.retryable || 0), contacts, conversations, campaigns } }); });
export const getStatusDistribution = ErrorWrapper(async (req, res) => { const data = await WhatsAppMessage.aggregate([{ $match: messageMatch(req) }, { $group: { _id: '$status', value: { $sum: 1 } } }, { $project: { _id: 0, status: '$_id', value: 1 } }, { $sort: { value: -1 } }]); res.json({ success: true, data }); });
export const getDailyActivity = ErrorWrapper(async (req, res) => { const days = Math.min(Math.max(Number.parseInt(req.query.days, 10) || 7, 1), 90); const since = new Date(Date.now() - days * 86400000); const data = await WhatsAppMessage.aggregate([{ $match: { workspaceId: workspace(req), createdAt: { $gte: since }, direction: { $in: ['inbound', 'outbound'] } } }, { $group: { _id: { day: { $dateToString: { date: '$createdAt', format: '%Y-%m-%d' } }, direction: '$direction' }, count: { $sum: 1 } } }, { $sort: { '_id.day': 1 } }]); res.json({ success: true, data }); });
export const getMessaging = ErrorWrapper(async (req, res) => {
  const match = messageMatch(req);
  const [categoryRows, statusRows, dailyRows] = await Promise.all([
    WhatsAppMessage.aggregate([{ $match: match }, { $group: { _id: { $ifNull: ['$category', 'service'] }, count: { $sum: 1 } } }]),
    WhatsAppMessage.aggregate([{ $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    WhatsAppMessage.aggregate([{ $match: match }, { $group: { _id: { date: { $dateToString: { date: '$createdAt', format: '%Y-%m-%d' } }, category: { $ifNull: ['$category', 'service'] } }, count: { $sum: 1 } } }, { $sort: { '_id.date': 1 } }]),
  ]);
  const usage = { marketing: { count: 0, cost: 0 }, authentication: { count: 0, cost: 0 }, service: { count: 0, cost: 0 }, utility: { count: 0, cost: 0 }, total: { count: 0, cost: 0 } };
  for (const row of categoryRows) { const category = String(row._id || 'service').toLowerCase() === 'auth' ? 'authentication' : String(row._id || 'service').toLowerCase(); const key = usage[category] ? category : 'service'; usage[key].count += row.count; usage.total.count += row.count; }
  const statuses = Object.fromEntries(statusRows.map((row) => [row._id, row.count]));
  const delivery = { totalSent: usage.total.count, delivered: (statuses.delivered || 0) + (statuses.read || 0), read: statuses.read || 0, failed: (statuses.failed || 0) + (statuses.retryable || 0) };
  const seriesMap = new Map();
  for (const row of dailyRows) { const date = row._id.date; const current = seriesMap.get(date) || { date, marketing: 0, authentication: 0, service: 0, utility: 0, totalSent: 0, cost: 0, freeService: 0 }; const category = String(row._id.category || 'service').toLowerCase() === 'auth' ? 'authentication' : String(row._id.category || 'service').toLowerCase(); current[usage[category] ? category : 'service'] += row.count; current.totalSent += row.count; if (category === 'service') current.freeService += row.count; seriesMap.set(date, current); }
  res.json({ success: true, data: { usage, delivery, charts: { series: [...seriesMap.values()] }, status: statusRows, types: await WhatsAppMessage.aggregate([{ $match: match }, { $group: { _id: '$type', count: { $sum: 1 } } }]) } });
});
export const getCampaignAnalytics = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.campaignId)) throw new ErrorHandler(404, 'Campaign not found'); const item = await WhatsAppCampaign.findOne({ _id: req.params.campaignId, workspaceId: workspace(req), isDeleted: { $ne: true } }).select('name status stats createdAt').lean(); if (!item) throw new ErrorHandler(404, 'Campaign not found'); res.json({ success: true, data: item }); });
export const getCampaignLogs = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.campaignId)) throw new ErrorHandler(404, 'Campaign not found'); const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1); const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100); const filter = { workspaceId: workspace(req), campaignId: req.params.campaignId, direction: 'outbound', ...(req.query.status ? { status: String(req.query.status) } : {}) }; const [items, total] = await Promise.all([WhatsAppMessage.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), WhatsAppMessage.countDocuments(filter)]); res.json({ success: true, data: { items, messages: items, total, page, totalPages: Math.ceil(total / limit) } }); });
export const getTeamPerformance = ErrorWrapper(async (req, res) => { const data = await WhatsAppConversation.aggregate([{ $match: { workspaceId: workspace(req), assignedTo: { $ne: null } } }, { $group: { _id: '$assignedTo', conversations: { $sum: 1 }, unread: { $sum: '$unreadCount' } } }, { $sort: { conversations: -1 } }]); res.json({ success: true, data }); });
export const getTemplateAnalytics = ErrorWrapper(async (req, res) => { const name = String(req.params.templateName || '').trim(); if (!name) throw new ErrorHandler(400, 'Template name is required'); const connection = await WhatsAppConnection.findOne({ workspaceId: workspace(req), status: 'connected' }).select('wabaId').lean(); const templateFilter = { workspaceId: workspace(req), name, ...(connection?.wabaId ? { wabaId: connection.wabaId } : {}) }; const [rows, template] = await Promise.all([WhatsAppMessage.aggregate([{ $match: { ...messageMatch(req), templateName: name } }, { $group: { _id: '$status', count: { $sum: 1 } } }]), WhatsAppTemplate.findOne(templateFilter).select('name language category status wabaId').lean()]); const metrics = Object.fromEntries(rows.map((row) => [row._id, row.count])); res.json({ success: true, data: { template, templateName: name, total: rows.reduce((sum, row) => sum + row.count, 0), sent: (metrics.sent || 0) + (metrics.delivered || 0) + (metrics.read || 0), delivered: (metrics.delivered || 0) + (metrics.read || 0), read: metrics.read || 0, failed: (metrics.failed || 0) + (metrics.retryable || 0), byStatus: rows } }); });
export const getAccountDetails = ErrorWrapper(async (req, res) => { const connection = await WhatsAppConnection.findOne({ workspaceId: workspace(req) }).select('-accessToken -flowPrivateKey').lean(); if (!connection) return res.json({ success: true, data: { connected: false } }); res.json({ success: true, data: { connected: connection.status === 'connected', wabaId: connection.wabaId, phoneNumberId: connection.phoneNumberId, displayPhoneNumber: connection.displayPhoneNumber, verifiedName: connection.verifiedName, qualityRating: connection.qualityRating, webhookStatus: connection.webhookStatus, lastValidatedAt: connection.lastValidatedAt } }); });

export const syncAccountDetails = ErrorWrapper(async (req, res) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: workspace(req), status: 'connected' }).select('+accessToken').lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  const url = new URL(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}`);
  url.searchParams.set('fields', 'display_phone_number,verified_name,quality_rating,status');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new ErrorHandler(502, data.error?.message || 'Meta account details could not be refreshed');
  const updated = await WhatsAppConnection.findOneAndUpdate({ _id: connection._id, workspaceId: workspace(req) }, { $set: { displayPhoneNumber: data.display_phone_number || connection.displayPhoneNumber, verifiedName: data.verified_name || connection.verifiedName, qualityRating: data.quality_rating || connection.qualityRating, lastValidatedAt: new Date() } }, { new: true }).select('-accessToken -flowPrivateKey').lean();
  res.json({ success: true, data: { connected: true, wabaId: updated.wabaId, phoneNumberId: updated.phoneNumberId, displayPhoneNumber: updated.displayPhoneNumber, verifiedName: updated.verifiedName, qualityRating: updated.qualityRating, webhookStatus: updated.webhookStatus, lastValidatedAt: updated.lastValidatedAt } });
});

export const getFlowResponses = ErrorWrapper(async (req, res) => {
  const flowId = String(req.params.id || '').trim();
  if (!flowId) throw new ErrorHandler(400, 'Flow ID is required');
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 100);
  const responses = await WhatsAppFlowLog.find({ workspaceId: workspace(req), flowId, status: 'COMPLETED' }).sort({ completedAt: -1 }).limit(limit).lean();
  res.json({ success: true, data: responses.map((item) => ({ id: item._id, flowId: item.flowId, customerPhone: item.customerPhone, completedAt: item.completedAt, responseData: item.responseData, lastScreen: item.lastScreen })) });
});

export const getActivityLogs = ErrorWrapper(async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
  const [messages, conversations] = await Promise.all([
    WhatsAppMessage.find({ workspaceId: workspace(req) }).sort({ createdAt: -1 }).limit(limit).select('direction type status text error createdAt conversationId').lean(),
    WhatsAppConversation.find({ workspaceId: workspace(req) }).sort({ updatedAt: -1 }).limit(Math.ceil(limit / 2)).select('updatedAt assignedTo unreadCount').lean(),
  ]);
  const logs = messages.map((item) => ({ id: item._id, action: `message_${item.direction}`, description: item.text || `${item.type} message`, status: item.status, error: item.error || '', timestamp: item.createdAt, conversationId: item.conversationId }));
  for (const item of conversations) logs.push({ id: item._id, action: 'conversation_updated', description: 'Conversation updated', status: item.unreadCount ? 'unread' : 'read', timestamp: item.updatedAt, conversationId: item._id });
  logs.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  res.json({ success: true, data: logs.slice(0, limit) });
});

export const getAuditLogs = ErrorWrapper(async (req, res) => {
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const filter = { workspaceId: workspace(req), ...(req.query.action ? { action: String(req.query.action).slice(0, 120) } : {}) };
  const [items, total] = await Promise.all([
    WhatsAppAuditEvent.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).populate('actorId', 'name email').lean(),
    WhatsAppAuditEvent.countDocuments(filter),
  ]);
  res.json({ success: true, data: { items, total, page, totalPages: Math.ceil(total / limit) } });
});
