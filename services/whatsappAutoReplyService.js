import crypto from 'crypto';
import mongoose from 'mongoose';
import WhatsAppAutomation from '../models/WhatsAppAutomation.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import { normalizePhoneNumber } from '../utils/phone.js';

// Per-phone cooldown between lead auto-replies, mirroring crm_server's
// per-phone outbound cooldown. Guards against Meta redelivery, repeat form
// submits, and overlapping meta/website rules spamming the same number.
const cooldownMs = () => {
  const hours = Number(process.env.WHATSAPP_AUTOREPLY_COOLDOWN_HOURS || 24);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3600_000;
};

const templateAction = (rule) => {
  const action = rule.actionData || {};
  return {
    templateName: String(action.template_name || action.templateName || '').trim(),
    language: String(action.language || action.languageCode || 'en_US'),
  };
};

const markExecuted = (rule, workspaceId) =>
  WhatsAppAutomation.updateOne(
    { _id: rule._id, workspaceId },
    { $inc: { executionCount: 1 }, $set: { lastExecutedAt: new Date() } },
  );

// Widget auth: the site embeds a key derived from its WhatsApp number id.
// Fail closed when no secret is configured, like the Meta webhook path.
export function websiteWidgetKey(phoneNumberId) {
  const secret = process.env.WHATSAPP_WIDGET_SECRET || process.env.FB_APP_SECRET || process.env.META_APP_SECRET;
  if (!secret) return null;
  return crypto.createHmac('sha256', secret).update(String(phoneNumberId)).digest('hex');
}

// Shared send path: connected number + APPROVED template (with language
// fallback) + idempotency + cooldown, then Graph send. Never throws —
// callers fire and forget.
async function sendReplyTemplate({ workspaceId, phone, templateName, language, idempotencyKey, source }) {
  const connection = await WhatsAppConnection.findOne({ workspaceId, status: 'connected' }).select('+accessToken');
  if (!connection) return { sent: false, reason: 'WhatsApp not connected' };
  let approved = await WhatsAppTemplate.findOne({
    workspaceId, wabaId: connection.wabaId, name: templateName, language, status: 'APPROVED',
  }).select('category language').lean();
  let languageUsed = language;
  if (!approved) {
    approved = await WhatsAppTemplate.findOne({
      workspaceId, wabaId: connection.wabaId, name: templateName, status: 'APPROVED',
    }).sort({ updatedAt: -1 }).select('category language').lean();
    if (!approved) return { sent: false, reason: 'Template is not approved' };
    languageUsed = approved.language;
    console.warn(`[WhatsApp] Auto-reply template "${templateName}" has no APPROVED "${language}" variant; falling back to "${languageUsed}".`);
  }
  const contact = await WhatsAppContact.findOneAndUpdate(
    { workspaceId, phone },
    { $setOnInsert: { workspaceId, phone, source: source || 'lead', status: 'active' } },
    { upsert: true, new: true },
  );
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId, contactId: contact._id },
    { $setOnInsert: { workspaceId, contactId: contact._id } },
    { upsert: true, new: true },
  );
  if (contact.status === 'blocked') return { sent: false, reason: 'Contact is blocked' };
  // Reserve the row BEFORE the Graph call so concurrent redeliveries
  // collide on the unique index instead of double-sending.
  let reserved;
  try {
    reserved = await WhatsAppMessage.create({
      workspaceId,
      conversationId: conversation._id,
      direction: 'outbound',
      type: 'template',
      text: templateName,
      templateName,
      templateLanguage: languageUsed,
      status: 'queued',
      idempotencyKey,
    });
  } catch (error) {
    if (error?.code === 11000) return { sent: true, duplicate: true };
    throw error;
  }
  const recent = await WhatsAppMessage.findOne({
    workspaceId,
    conversationId: conversation._id,
    direction: 'outbound',
    _id: { $ne: reserved._id },
    idempotencyKey: /^lead-autoreply:/,
    createdAt: { $gt: new Date(Date.now() - cooldownMs()) },
  }).select('_id').lean();
  if (recent) {
    await WhatsAppMessage.deleteOne({ _id: reserved._id, workspaceId });
    return { sent: false, reason: 'Cooldown' };
  }
  const category = String(approved.category || 'MARKETING').toLowerCase();
  const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: phone,
      type: 'template',
      template: { name: templateName, language: { code: languageUsed } },
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error || !data.messages?.[0]?.id) {
    await WhatsAppMessage.updateOne(
      { _id: reserved._id, workspaceId },
      { $set: { status: 'failed', error: String(data.error?.message || `Graph send failed (${response.status})`).slice(0, 500) } },
    );
    throw new Error(String(data.error?.message || `Graph send failed (${response.status})`));
  }
  await WhatsAppMessage.updateOne(
    { _id: reserved._id, workspaceId },
    {
      $set: {
        status: 'accepted',
        providerMessageId: data.messages[0].id,
        category: ['marketing', 'utility', 'authentication', 'service'].includes(category) ? category : 'marketing',
      },
    },
  );
  await WhatsAppConversation.updateOne(
    { _id: conversation._id, workspaceId },
    { $set: { lastMessageAt: new Date(), lastMessagePreview: templateName } },
  );
  return { sent: true };
}

// Meta lead ads: exact mapping lookup by integration + ad, mirroring
// crm_server's fireMetaLeadAutomation. Unmapped ads never fall through.
export async function fireMetaLeadReply({ workspaceId, phone, adId, leadgenId, connectionId }) {
  try {
    if (!phone || !adId) return { sent: false, reason: 'Missing phone or ad' };
    const rule = await WhatsAppAutomation.findOne({
      workspaceId,
      enabled: true,
      triggerType: 'meta_lead',
      'triggerCondition.adId': String(adId),
      'triggerCondition.integrationId': String(connectionId),
    }).lean();
    if (!rule || rule.actionType !== 'reply_template') return { sent: false, reason: 'Unmapped' };
    const { templateName, language } = templateAction(rule);
    if (!templateName) return { sent: false, reason: 'No template mapped' };
    const result = await sendReplyTemplate({
      workspaceId,
      phone,
      templateName,
      language,
      idempotencyKey: `lead-autoreply:meta:${rule._id}:${leadgenId}`,
      source: 'facebook',
    });
    if (result.sent && !result.duplicate) await markExecuted(rule, workspaceId);
    return result;
  } catch (error) {
    console.error('[WhatsApp] Meta lead auto-reply failed:', error.message);
    return { sent: false, reason: error.message };
  }
}

// Website enquiries: longest keyword wins, case-insensitive, mirroring
// crm_server's fireWebsiteLeadAutomation. Pure matcher below is covered by
// scripts/whatsapp-autoreply.test.mjs.
const requirementKeys = ['requirement', 'requirements', 'service', 'message', 'enquiry', 'enquiryDetails', 'details', 'notes', 'subject', 'treatment', 'course', 'product'];

export function pickWebsiteRule(rules, body) {
  // Corpus is the enquiry's own requirement fields only — never the raw
  // body, so generic keys (phone, name, service) can't over-match.
  const corpus = requirementKeys.flatMap((key) => {
    const value = body?.[key];
    return value == null || typeof value === 'object' ? [] : [String(value)];
  }).join('\n').toLowerCase();
  let winner = null;
  for (const rule of rules) {
    const requirement = String(rule.triggerCondition?.requirementNormalized || rule.triggerCondition?.requirement || '').trim().toLowerCase();
    if (!requirement || !corpus.includes(requirement)) continue;
    if (!winner || requirement.length > winner.requirement.length) winner = { rule, requirement };
  }
  return winner;
}

export async function fireWebsiteLeadReply({ workspaceId, phone, body }) {
  try {
    if (!phone) return { sent: false, reason: 'Missing phone' };
    const rules = await WhatsAppAutomation.find({
      workspaceId,
      enabled: true,
      triggerType: 'website_lead',
      actionType: 'reply_template',
    }).lean();
    const winner = pickWebsiteRule(rules, body || {});
    if (!winner) return { sent: false, reason: 'No keyword match' };
    const { templateName, language } = templateAction(winner.rule);
    if (!templateName) return { sent: false, reason: 'No template mapped' };
    const day = new Date().toISOString().slice(0, 10);
    const result = await sendReplyTemplate({
      workspaceId,
      phone,
      templateName,
      language,
      idempotencyKey: `lead-autoreply:website:${winner.rule._id}:${phone}:${day}`,
      source: 'website',
    });
    if (result.sent && !result.duplicate) await markExecuted(winner.rule, workspaceId);
    return result;
  } catch (error) {
    console.error('[WhatsApp] Website lead auto-reply failed:', error.message);
    return { sent: false, reason: error.message };
  }
}

// Public website-form ingress. The widget embeds the workspace's WhatsApp
// phoneNumberId plus a keyed widget token; no JWT, rate-limited like webhooks.
export async function receiveWebsiteLead(req, res) {
  try {
    const { phoneNumberId, key, phone, mobile, whatsappNumber, name } = req.body || {};
    if (!phoneNumberId) {
      return res.status(400).json({ success: false, message: 'phoneNumberId is required.' });
    }
    const expected = websiteWidgetKey(phoneNumberId);
    if (!expected) {
      return res.status(503).json({ success: false, message: 'Website leads are not configured.' });
    }
    const provided = Buffer.from(String(key || ''));
    const wanted = Buffer.from(expected);
    if (provided.length !== wanted.length || !crypto.timingSafeEqual(provided, wanted)) {
      return res.status(403).json({ success: false, message: 'Invalid widget key.' });
    }
    const connection = await WhatsAppConnection.findOne({ phoneNumberId: String(phoneNumberId), status: 'connected' }).select('workspaceId').lean();
    if (!connection) {
      return res.status(404).json({ success: false, message: 'Unknown workspace.' });
    }
    const normalized = normalizePhoneNumber(String(whatsappNumber || phone || mobile || ''));
    if (!normalized) {
      return res.status(400).json({ success: false, message: 'A valid phone number is required.' });
    }
    const result = await fireWebsiteLeadReply({ workspaceId: connection.workspaceId, phone: normalized, body: req.body || {} });
    return res.json({
      success: true,
      data: {
        contact: name || undefined,
        phone: normalized,
        replied: result.sent,
        reason: result.sent ? undefined : result.reason,
      },
    });
  } catch (error) {
    console.error('[WhatsApp] Website lead failed:', error.message);
    return res.status(500).json({ success: false, message: 'Website lead could not be processed.' });
  }
}
