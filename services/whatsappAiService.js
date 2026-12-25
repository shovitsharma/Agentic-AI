import axios from 'axios';
import User from '../models/User.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppProduct from '../models/WhatsAppProduct.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import { broadcastWorkspaceToClients } from '../config/websocket.js';

const endpoint = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
const model = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const stripThinking = (value) => String(value || '').replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim();
const escape = (value) => String(value || '').slice(0, 500);

const callProvider = async (key, systemPrompt, messages, selectedModel) => {
  if (!key) throw new Error('GROQ_API_KEY is not configured');
  const response = await axios.post(`${endpoint}/chat/completions`, {
    model: selectedModel || model, messages: [{ role: 'system', content: systemPrompt }, ...messages],
    temperature: 0.4, max_tokens: 800, reasoning_effort: 'low', reasoning_format: 'hidden',
  }, { timeout: 25000, headers: { Authorization: `Bearer ${key}` } });
  return stripThinking(response.data?.choices?.[0]?.message?.content);
};

const serviceText = async (workspaceId, configured) => {
  if (configured) {
    try {
      const parsed = JSON.parse(configured);
      if (Array.isArray(parsed)) return parsed.filter((item) => item?.name).map((item, index) => `${index + 1}. ${item.name}${item.description ? ` (${item.description})` : ''}${item.price ? ` - ${item.price}` : ''}`).join('\n');
    } catch { /* legacy plain text */ }
    return configured;
  }
  const products = await WhatsAppProduct.find({ workspaceId, active: true }).sort({ name: 1 }).limit(100).lean();
  return products.map((item, index) => `${index + 1}. ${item.name}${item.description ? ` (${item.description})` : ''}${item.price ? ` - ${item.currency} ${item.price}` : ''}`).join('\n');
};

export async function runWhatsAppAi({ connection, contact, conversation, incomingText, inboundMessageId }) {
  const workspaceId = connection.workspaceId;
  // NOTE: listing businessName alongside +groqApiKey narrows the projection
  // to those paths only, silently dropping enabled/systemPrompt/model (the
  // bot then reads "disabled" forever). Select every subpath explicitly.
  const owner = await User.findById(workspaceId).select('businessName whatsappAiBot.enabled whatsappAiBot.systemPrompt whatsappAiBot.servicesAndPrices whatsappAiBot.model +whatsappAiBot.groqApiKey').lean();
  const bot = owner?.whatsappAiBot;
  if (!bot?.enabled || !incomingText) {
    console.log(`[WhatsApp] AI skipped (enabled=${!!bot?.enabled}, hasText=${!!incomingText}) for workspace ${workspaceId}`);
    return false;
  }
  const key = bot.groqApiKey ? decryptSecret(bot.groqApiKey) : process.env.GROQ_API_KEY;
  if (!key) console.error(`[WhatsApp] AI has no Groq key (workspace ${workspaceId})`);
  const history = (await WhatsAppMessage.find({ workspaceId, conversationId: conversation._id }).sort({ createdAt: -1 }).limit(20).lean()).reverse()
    .filter((item) => item.text).map((item) => ({ role: item.direction === 'inbound' ? 'user' : 'assistant', content: escape(item.text) }));
  if (!history.length || history.at(-1)?.role !== 'user') history.push({ role: 'user', content: escape(incomingText) });
  const products = await serviceText(workspaceId, bot.servicesAndPrices);
  const memory = contact.botMemory || {};
  const systemPrompt = [
    owner.businessName ? `Business name: ${owner.businessName}` : '', bot.systemPrompt || '',
    products ? `PRODUCTS / SERVICES AND PRICES:\n${products}` : '',
    `Known customer details: ${JSON.stringify(memory)}. Do not ask for details already known.`,
    'You are this business WhatsApp support assistant. Reply briefly and politely in the customer language. Never invent prices, policies, or promises. Do not mention AI. Keep under 600 characters.',
    'Append exactly one line: ###META###{"contactName":"","requirement":"","intent":"general|interested|booking_request|complaint|other_request"}.',
  ].filter(Boolean).join('\n\n');
  const raw = await callProvider(key, systemPrompt, history, bot.model);
  if (!raw) {
    console.error(`[WhatsApp] AI provider returned empty reply (workspace ${workspaceId})`);
    return false;
  }
  const marker = raw.indexOf('###META###');
  const reply = (marker >= 0 ? raw.slice(0, marker) : raw).trim();
  let meta = {};
  if (marker >= 0) { try { meta = JSON.parse(raw.slice(marker + 10).trim()); } catch { /* metadata is optional */ } }
  if (!reply) return false;
  const idempotencyKey = `ai:${conversation._id}:${inboundMessageId}`;
  if (await WhatsAppMessage.exists({ workspaceId, idempotencyKey })) return true;
  const pending = await WhatsAppMessage.create({ workspaceId, conversationId: conversation._id, direction: 'outbound', type: 'text', text: reply, status: 'sending', idempotencyKey });
  try {
    const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to: contact.phone, type: 'text', text: { preview_url: false, body: reply } }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error || !data.messages?.[0]?.id) throw new Error(data.error?.message || 'Meta rejected AI reply');
    const sent = await WhatsAppMessage.findByIdAndUpdate(pending._id, { status: 'accepted', providerMessageId: data.messages[0].id }, { new: true }).lean();
    await WhatsAppConversation.updateOne({ _id: conversation._id, workspaceId }, { $set: { lastMessageAt: new Date(), lastMessagePreview: reply } });
    const name = String(meta.contactName || '').trim().slice(0, 100);
    const requirement = String(meta.requirement || '').trim().slice(0, 300);
    if (name || requirement) await WhatsAppContact.updateOne({ _id: contact._id, workspaceId }, { $set: { ...(name ? { name } : {}), ...(requirement ? { 'botMemory.requirement': requirement } : {}), 'botMemory.updatedAt': new Date() } });
    broadcastWorkspaceToClients(workspaceId, { type: 'whatsapp.message.created', conversationId: String(conversation._id), message: sent });
    return true;
  } catch (error) {
    await WhatsAppMessage.findByIdAndUpdate(pending._id, { status: 'retryable', error: String(error.message).slice(0, 500) });
    throw error;
  }
}
