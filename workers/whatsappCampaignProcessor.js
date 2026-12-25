import { whatsappCampaignQueue } from '../config/queue.js';
import WhatsAppCampaign from '../models/WhatsAppCampaign.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppGroup from '../models/WhatsAppGroup.js';
import WhatsAppFlow from '../models/WhatsAppFlow.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import crypto from 'crypto';
import mongoose from 'mongoose';

const graphVersion = 'v24.0';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const refreshCampaignStats = async (campaignId, workspaceId) => {
  const [stats] = await WhatsAppMessage.aggregate([
    { $match: { campaignId, workspaceId, direction: 'outbound' } },
    { $group: { _id: null, sent: { $sum: { $cond: [{ $in: ['$status', ['accepted', 'sent', 'delivered', 'read']] }, 1, 0] } }, delivered: { $sum: { $cond: [{ $in: ['$status', ['delivered', 'read']] }, 1, 0] } }, read: { $sum: { $cond: [{ $eq: ['$status', 'read'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $in: ['$status', ['failed', 'retryable']] }, 1, 0] } } } },
  ]);
  await WhatsAppCampaign.updateOne({ _id: campaignId, workspaceId }, { $set: { 'stats.sent': stats?.sent || 0, 'stats.delivered': stats?.delivered || 0, 'stats.read': stats?.read || 0, 'stats.failed': stats?.failed || 0 } });
};
const campaignDeliveryState = async (campaignId, workspaceId) => {
  const [state] = await WhatsAppMessage.aggregate([
    { $match: { campaignId, workspaceId, direction: 'outbound' } },
    { $group: { _id: null, sent: { $sum: { $cond: [{ $in: ['$status', ['accepted', 'sent', 'delivered', 'read']] }, 1, 0] } }, failed: { $sum: { $cond: [{ $in: ['$status', ['failed', 'retryable']] }, 1, 0] } }, pending: { $sum: { $cond: [{ $in: ['$status', ['queued', 'sending']] }, 1, 0] } } } },
  ]);
  return state || { sent: 0, failed: 0, pending: 0 };
};

const templateComponents = (campaign, contact) => {
  const mapping = campaign.segmentFilters?.variableMapping;
  if (mapping && typeof mapping === 'object' && !Array.isArray(mapping)) {
    const valueFor = (field) => {
      const aliases = { name: ['name', 'wa_name'], wa_name: ['wa_name', 'name'], phone: ['phone', 'mobile'], email: ['email'] };
      const fields = aliases[field] || [field];
      return fields.map((key) => contact?.[key] ?? contact?.data?.[key]).find((value) => value !== undefined && value !== null) || '';
    };
    const parameters = Object.keys(mapping).sort((a, b) => Number(a) - Number(b)).map((key) => ({ type: 'text', text: String(valueFor(String(mapping[key]))) }));
    if (parameters.length) return [{ type: 'body', parameters }];
  }
  if (Array.isArray(campaign.components) && campaign.components.length) return campaign.components;
  const values = String(campaign.message || '').split(',').map((value) => value.trim()).filter(Boolean);
  if (!values.length) return [];
  return [{ type: 'body', parameters: values.map((value) => ({ type: 'text', text: value })) }];
};
const campaignCategory = (campaign) => ['marketing', 'utility', 'authentication', 'service'].includes(String(campaign.messageCategory || '').toLowerCase()) ? String(campaign.messageCategory).toLowerCase() : (String(campaign.type || '').toLowerCase() === 'transactional' ? 'utility' : 'marketing');

const buildPayload = (campaign, phone, contact) => {
  if (campaign.flowMetaId && campaign.message_type !== 'template') return { messaging_product: 'whatsapp', to: phone, type: 'interactive', interactive: { type: 'flow', body: { text: campaign.flowDescription || 'Please fill out this form.' }, action: { name: 'flow', parameters: { flow_message_version: '3', flow_token: `cmp_${campaign._id}`, flow_id: String(campaign.flowMetaId), flow_cta: 'Fill Form', mode: 'published' } } } };
  if (campaign.message_type === 'template') {
    const payload = { messaging_product: 'whatsapp', to: phone, type: 'template', template: { name: campaign.templateName, language: { code: campaign.languageCode || 'en_US' } } };
    const components = templateComponents(campaign, contact);
    if (components.length) payload.template.components = components;
    return payload;
  }
  if (campaign.mediaId && ['image', 'video', 'audio', 'document'].includes(campaign.mediaType)) return { messaging_product: 'whatsapp', to: phone, type: campaign.mediaType, [campaign.mediaType]: { id: campaign.mediaId, ...(campaign.mediaCaption ? { caption: campaign.mediaCaption } : {}) } };
  return { messaging_product: 'whatsapp', to: phone, type: 'text', text: { preview_url: false, body: campaign.message || '' } };
};

const sendRecipient = async (campaign, connection, contact, runToken) => {
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId: campaign.workspaceId, contactId: contact._id },
    { $setOnInsert: { workspaceId: campaign.workspaceId, contactId: contact._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const idempotencyKey = `campaign:${campaign._id}:contact:${contact._id}`;
  const persistedComponents = campaign.message_type === 'template' ? templateComponents(campaign, contact) : [];
  const isFlow = Boolean(campaign.flowMetaId && campaign.message_type !== 'template');
  const existing = await WhatsAppMessage.findOne({ workspaceId: campaign.workspaceId, idempotencyKey }).lean();
  if (existing?.status === 'accepted' || existing?.status === 'sent' || existing?.status === 'delivered' || existing?.status === 'read') return true;
  if (campaign.message_type !== 'template' && (!conversation.lastInboundAt || Date.now() - new Date(conversation.lastInboundAt).getTime() > 24 * 60 * 60 * 1000)) {
    await WhatsAppMessage.updateOne({ workspaceId: campaign.workspaceId, idempotencyKey }, { $setOnInsert: { conversationId: conversation._id, campaignId: campaign._id, direction: 'outbound', type: isFlow ? 'interactive' : (campaign.mediaId ? campaign.mediaType : 'text'), category: campaignCategory(campaign), flowId: campaign.segmentFilters?.flowId || '', mediaId: campaign.mediaId || '', mediaType: campaign.mediaType || '', text: campaign.message || campaign.mediaCaption || '', templateComponents: persistedComponents, status: 'failed', error: 'WhatsApp customer-service window expired; use an approved template' } }, { upsert: true });
    return false;
  }
  const attemptToken = crypto.randomUUID();
  const staleCutoff = new Date(Date.now() - 120000);
  let message = await WhatsAppMessage.findOneAndUpdate(
    { workspaceId: campaign.workspaceId, idempotencyKey, $or: [{ status: { $in: ['queued', 'retryable', 'failed'] } }, { status: 'sending', $or: [{ attemptAt: { $lt: staleCutoff } }, { attemptAt: null }] }] },
    { $set: { status: 'sending', attemptAt: new Date(), attemptToken } },
    { new: true },
  ).lean();
  if (!message && !existing) {
    try {
      message = await WhatsAppMessage.create({ workspaceId: campaign.workspaceId, conversationId: conversation._id, campaignId: campaign._id, direction: 'outbound', type: campaign.message_type === 'template' ? 'template' : (isFlow ? 'interactive' : (campaign.mediaId ? campaign.mediaType : 'text')), category: campaignCategory(campaign), flowId: campaign.segmentFilters?.flowId || '', mediaId: campaign.mediaId || '', mediaType: campaign.mediaType || '', mediaCaption: campaign.mediaCaption || '', templateName: campaign.templateName || '', templateLanguage: campaign.languageCode || '', templateComponents: persistedComponents, text: campaign.message || campaign.flowDescription || campaign.templateName || campaign.mediaCaption || '', status: 'sending', attemptAt: new Date(), attemptToken, idempotencyKey });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      message = null;
    }
  }
  if (!message) return null;
  let timeout;
  try {
    const abortController = new AbortController();
    timeout = setTimeout(() => abortController.abort(), 15000);
    const response = await fetch(`https://graph.facebook.com/${graphVersion}/${connection.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildPayload(campaign, contact.phone, contact)),
      signal: abortController.signal,
    });
    clearTimeout(timeout);
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error || !data.messages?.[0]?.id) throw new Error(data.error?.message || 'Meta rejected campaign message');
    const claimed = await WhatsAppMessage.updateOne({ _id: message._id, status: 'sending', attemptToken }, { $set: { status: 'accepted', providerMessageId: data.messages[0].id }, $unset: { error: '', attemptToken: '' } });
    if (!claimed.modifiedCount) return null;
    await WhatsAppConversation.updateOne({ _id: conversation._id, workspaceId: campaign.workspaceId }, { $set: { lastMessageAt: new Date(), lastMessagePreview: message.text } });
    await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: campaign.workspaceId, status: 'Processing', runToken }, { $set: { lastError: '' } });
    return true;
  } catch (error) {
    clearTimeout(timeout);
    const failed = await WhatsAppMessage.updateOne({ _id: message._id, status: 'sending', attemptToken }, { $set: { status: 'retryable', error: error.message }, $unset: { attemptToken: '' } });
    if (!failed.modifiedCount) return null;
    await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: campaign.workspaceId, status: 'Processing', runToken }, { $set: { lastError: error.message, lastErrorAt: new Date() } });
    return false;
  }
};

whatsappCampaignQueue.process('sendCampaign', async (job) => {
  const runToken = crypto.randomUUID();
  const claimFilter = { _id: job.data.campaignId, workspaceId: job.data.workspaceId, isDeleted: { $ne: true }, $or: [{ status: { $in: ['Queued', 'Scheduled', 'Failed'] } }, ...(job.data.resume ? [{ status: 'Processing', updatedAt: { $lt: new Date(Date.now() - 120000) } }] : [])] };
  const campaign = await WhatsAppCampaign.findOneAndUpdate(claimFilter, { $set: { status: 'Processing', runToken, lastError: '' } }, { new: true }).lean();
  if (!campaign) return { skipped: true };
  const connection = await WhatsAppConnection.findOne({ workspaceId: campaign.workspaceId, phoneNumberId: campaign.whatsappPhoneNumberId, status: 'connected' }).select('+accessToken').lean();
  if (!connection) {
    await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: campaign.workspaceId, runToken }, { $set: { status: 'Failed', lastError: 'WhatsApp account is not connected', lastErrorAt: new Date() } });
    throw new Error('WhatsApp account is not connected');
  }
  if (campaign.message_type === 'template' && campaign.templateName) {
    const template = await WhatsAppTemplate.findOne({ workspaceId: campaign.workspaceId, wabaId: connection.wabaId, name: campaign.templateName, language: campaign.languageCode || 'en_US' }).select('category').lean();
    campaign.messageCategory = template?.category;
  }
  const groups = await WhatsAppGroup.find({ workspaceId: campaign.workspaceId, _id: { $in: campaign.contactLists || [] } }).select('members.memberId members.phone').lean();
  const groupContactIds = groups.flatMap((group) => group.members.map((member) => member.memberId).filter(Boolean));
  const groupPhones = groups.flatMap((group) => group.members.map((member) => String(member.phone || '').replace(/[\s().-]/g, '')).filter((phone) => /^\+?[1-9]\d{7,14}$/.test(phone)).map((phone) => phone.startsWith('+') ? phone : `+${phone}`));
  const tagFilters = Array.isArray(campaign.segmentFilters?.tags) ? campaign.segmentFilters.tags : [];
  const sourceFilters = Array.isArray(campaign.segmentFilters?.sources) ? campaign.segmentFilters.sources.filter(Boolean) : campaign.segmentFilters?.source ? [String(campaign.segmentFilters.source)] : [];
  const contactStatus = ['active', 'blocked'].includes(String(campaign.segmentFilters?.status || '')) ? String(campaign.segmentFilters.status) : 'active';
  const audienceIds = [...new Set([...(campaign.contactIds || []).map(String), ...groupContactIds.map(String)])];
  const baseAudience = [];
  if (audienceIds.length) baseAudience.push({ _id: { $in: audienceIds } });
  if (groupPhones.length) baseAudience.push({ phone: { $in: groupPhones } });
  const hasExplicitAudience = audienceIds.length > 0 || groupPhones.length > 0;
  const contactFilter = { workspaceId: campaign.workspaceId, status: contactStatus };
  if (sourceFilters.length) contactFilter.source = { $in: sourceFilters.slice(0, 50) };
  const audienceClauses = [];
  if (hasExplicitAudience) audienceClauses.push({ $or: baseAudience });
  if (tagFilters.length) audienceClauses.push({ tags: { $in: tagFilters.slice(0, 50) } });
  const assignedTo = String(campaign.segmentFilters?.assignedTo || campaign.segmentFilters?.assigned_to || '').trim();
  if (assignedTo) {
    const assignedConversations = await WhatsAppConversation.find({ workspaceId: campaign.workspaceId, assignedTo: assignedTo === 'unassigned' ? null : assignedTo }).select('contactId').lean();
    audienceClauses.push({ _id: { $in: assignedConversations.map((conversation) => conversation.contactId) } });
  }
  if (campaign.segmentFilters?.search) {
    const escaped = String(campaign.segmentFilters.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    audienceClauses.push({ $or: [{ name: new RegExp(escaped, 'i') }, { email: new RegExp(escaped, 'i') }, { phone: new RegExp(escaped, 'i') }] });
  }
  if (audienceClauses.length) contactFilter.$and = audienceClauses;
  const contacts = await WhatsAppContact.find(contactFilter).lean();
  if (campaign.segmentFilters?.flowId && campaign.message_type !== 'template') {
    if (!mongoose.isValidObjectId(campaign.segmentFilters.flowId)) throw new Error('Attached Flow is invalid');
    const flow = await WhatsAppFlow.findOne({ _id: campaign.segmentFilters.flowId, workspaceId: campaign.workspaceId, status: 'PUBLISHED' }).select('metaId description').lean();
    if (!flow?.metaId) throw new Error('Attached Flow must be published before sending');
    campaign.flowMetaId = flow.metaId;
    campaign.flowDescription = flow.description;
  }
  await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: campaign.workspaceId, status: 'Processing', runToken }, { $set: { 'stats.total': contacts.length } });
  if (!contacts.length) {
    await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: campaign.workspaceId, status: 'Processing', runToken }, { $set: { status: 'Failed', lastError: 'Campaign has no active contacts', lastErrorAt: new Date() } });
    return { total: 0, sent: 0, failed: 0 };
  }
  let sent = 0;
  let failed = 0;
  let inProgress = 0;
  const maxAttempts = Math.min(Math.max(Number(campaign.retryConfig?.maxAttempts || campaign.retryConfiguration?.maxAttempts || 3) || 3, 1), 5);
  for (const contact of contacts) {
    const currentCampaign = await WhatsAppCampaign.findOne({ _id: campaign._id, workspaceId: campaign.workspaceId, isDeleted: { $ne: true }, status: 'Processing', runToken }).select('_id').lean();
    if (!currentCampaign) return { total: contacts.length, sent, failed, status: 'Paused' };
    let result = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      result = await sendRecipient(campaign, connection, contact, runToken);
      if (result !== false || attempt === maxAttempts - 1) break;
      await sleep(Math.min(2000, 250 * (2 ** attempt)));
    }
    if (result === true) sent += 1;
    else if (result === false) failed += 1;
    else inProgress += 1;
    await sleep(50);
  }
  await refreshCampaignStats(campaign._id, campaign.workspaceId);
  if (inProgress) {
    await whatsappCampaignQueue.add('sendCampaign', { campaignId: campaign._id.toString(), workspaceId: campaign.workspaceId.toString(), resume: true }, { delay: 120000, jobId: `whatsapp-campaign-${campaign._id}-resume-${runToken}` });
    return { total: contacts.length, sent, failed, inProgress, status: 'Processing' };
  }
  const delivery = await campaignDeliveryState(campaign._id, campaign.workspaceId);
  const completed = delivery.pending === 0 && delivery.sent === contacts.length;
  await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: campaign.workspaceId, status: 'Processing', runToken }, { $set: { status: completed ? 'Completed' : 'Failed', lastError: completed ? '' : 'One or more recipients failed', lastErrorAt: completed ? null : new Date() } });
  if (failed) throw new Error(`Campaign delivery failed for ${failed} recipient(s)`);
  return { total: contacts.length, sent, failed };
});

whatsappCampaignQueue.on('error', (error) => console.error('[WhatsApp Campaign Queue]', error.message));

export default whatsappCampaignQueue;
