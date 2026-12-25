// Minimal outbound text send used by background jobs (CA document
// confirmations, reminders). Interactive chat still goes through the
// full sendMessage controller; this only covers free-text inside the open
// 24h window.
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import { countTemplateVars } from '../utils/whatsappSend.js';

export const sendOutboundTextMessage = async ({ connection, contact, conversation, text, idempotencyKey }) => {
  const body = String(text || '').trim();
  if (!body) return null;
  const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: contact.phone, type: 'text', text: { preview_url: false, body } }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  const providerMessageId = data?.messages?.[0]?.id;
  if (!response.ok || data.error || !providerMessageId) {
    console.error('[whatsappOutbound] send failed:', data?.error?.message || `HTTP ${response.status}`);
    return null;
  }
  let message;
  try {
    message = await WhatsAppMessage.create({
      workspaceId: connection.workspaceId,
      conversationId: conversation._id,
      direction: 'outbound',
      type: 'text',
      category: 'service',
      text: body,
      status: 'accepted',
      providerMessageId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  } catch (error) {
    if (error?.code !== 11000 || !idempotencyKey) throw error;
    return WhatsAppMessage.findOne({ workspaceId: connection.workspaceId, idempotencyKey }).lean();
  }
  await WhatsAppConversation.updateOne({ _id: conversation._id }, { $set: { lastMessageAt: new Date(), lastMessagePreview: body.slice(0, 140) } });
  return message;
};

// Approved-template send for messages that fall outside the 24h window
// (document reminders). Returns null when the template is not approved, no
// connection is usable, or Meta rejects the send.
export const sendOutboundTemplateMessage = async ({ connection, contact, conversation, templateName, templateLanguage = 'en_US', bodyParams = [], idempotencyKey }) => {
  const name = String(templateName || '').trim();
  if (!name || !connection?.wabaId) return { error: 'WhatsApp is not connected or template name is empty.' };
  const approved = await WhatsAppTemplate.findOne({ workspaceId: connection.workspaceId, wabaId: connection.wabaId, name, language: templateLanguage, status: 'APPROVED' }).lean();
  if (!approved) return { error: `Template "${name}" (${templateLanguage}) is not approved in Meta WhatsApp.` };
  const body = (Array.isArray(approved.components) ? approved.components : []).find((component) => String(component?.type || '').toUpperCase() === 'BODY');
  const required = countTemplateVars(body?.text);
  const paramCount = typeof required === 'number' ? required : (bodyParams?.length || 0);
  const params = paramCount > 0
    ? (bodyParams || []).slice(0, paramCount).map((value) => ({ type: 'text', text: String(value ?? '') }))
    : [];
  while (params.length < paramCount) {
    params.push({ type: 'text', text: '-' });
  }
  const components = params.length ? [{ type: 'body', parameters: params }] : [];
  const category = ['marketing', 'utility', 'authentication'].includes(String(approved.category || '').toLowerCase()) ? String(approved.category).toLowerCase() : 'utility';
  const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to: contact.phone, type: 'template', template: { name, language: { code: templateLanguage }, ...(components.length ? { components } : {}) } }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await response.json().catch(() => ({}));
  const providerMessageId = data?.messages?.[0]?.id;
  if (!response.ok || data.error || !providerMessageId) {
    const errorMsg = data?.error?.message || `HTTP ${response.status}`;
    console.error('[whatsappOutbound] template send failed:', errorMsg);
    return { error: errorMsg };
  }
  let message;
  try {
    message = await WhatsAppMessage.create({
      workspaceId: connection.workspaceId,
      conversationId: conversation._id,
      direction: 'outbound',
      type: 'template',
      category,
      templateName: name,
      templateLanguage,
      templateComponents: components,
      text: name,
      status: 'accepted',
      providerMessageId,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  } catch (error) {
    if (error?.code !== 11000 || !idempotencyKey) throw error;
    return WhatsAppMessage.findOne({ workspaceId: connection.workspaceId, idempotencyKey }).lean();
  }
  await WhatsAppConversation.updateOne({ _id: conversation._id }, { $set: { lastMessageAt: new Date(), lastMessagePreview: name } });
  return message;
};
