import mongoose from 'mongoose';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { decryptSecret, encryptSecret } from '../utils/vaultCrypto.js';
import { countTemplateVars, isWindowOpen } from '../utils/whatsappSend.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppCampaign from '../models/WhatsAppCampaign.js';
import WhatsAppGroup from '../models/WhatsAppGroup.js';
import WhatsAppMedia from '../models/WhatsAppMedia.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import WhatsAppAutomation from '../models/WhatsAppAutomation.js';
import WhatsAppFlowLog from '../models/WhatsAppFlowLog.js';
import WhatsAppFlow from '../models/WhatsAppFlow.js';
import User from '../models/User.js';
import XLSX from 'xlsx';
import { normalizePhoneNumber } from '../utils/phone.js';
import { broadcastWorkspaceToClients } from '../config/websocket.js';
import { runWhatsAppAi } from '../services/whatsappAiService.js';
import { handleCaInboundMedia, logCaInboundText } from '../services/caWhatsApp.js';
import WhatsAppWebhookEvent from '../models/WhatsAppWebhookEvent.js';
import { verifyWhatsAppWebhookSignature } from '../utils/whatsappWebhookSignature.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';

const workspaceId = (req) => req.workspaceId || req.user._id;
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanPhone = (value) => {
  const phone = String(value || '').replace(/[\s().-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new ErrorHandler(400, 'Phone must be in E.164 format, for example +14155552671');
  return phone;
};
const publicConnection = (connection) => connection ? {
  connected: connection.status === 'connected',
  wabaId: connection.wabaId,
  phoneNumberId: connection.phoneNumberId,
  displayPhoneNumber: connection.displayPhoneNumber,
  verifiedName: connection.verifiedName,
  qualityRating: connection.qualityRating,
  status: connection.status,
  webhookStatus: connection.webhookStatus,
  webhookError: connection.webhookError,
  lastValidatedAt: connection.lastValidatedAt,
} : { connected: false, status: 'disconnected', webhookStatus: 'unknown' };
const requireConnection = async (req) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: workspaceId(req) }).select('+accessToken');
  if (!connection || connection.status !== 'connected') throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  return connection;
};
const requirePhoneConnection = async (req) => {
  const connection = await requireConnection(req);
  if (String(req.params.numberId) !== String(connection.phoneNumberId)) throw new ErrorHandler(404, 'WhatsApp phone number not found');
  return connection;
};
const phoneGraph = async (connection, path, options = {}) => {
  const response = await fetch(`https://graph.facebook.com/v24.0/${path}`, { ...options, signal: options.signal || AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new ErrorHandler(502, data.error?.message || 'WhatsApp phone request failed');
  return data;
};
const resolveConversation = async (req, identifier) => {
  const filter = { workspaceId: workspaceId(req) };
  if (mongoose.isValidObjectId(identifier)) filter._id = identifier;
  else filter.contactId = (await WhatsAppContact.findOne({ workspaceId: workspaceId(req), phone: cleanPhone(identifier.startsWith('+') ? identifier : `+${identifier}`) }).select('_id').lean())?._id;
  return filter.contactId === undefined && !filter._id ? null : WhatsAppConversation.findOne(filter);
};

const runInboundAutomations = async (connection, contact, conversation, messageText, inboundMessageId, messageType = 'text', buttonPayload = '', isNewContact = false) => {
  let manualReplySent = false;
  const rules = await WhatsAppAutomation.find({ workspaceId: connection.workspaceId, enabled: true, triggerType: { $in: ['new_contact', 'incoming_message', 'keyword', 'button_reply', 'opt_out', 'out_of_office'] } }).sort({ updatedAt: 1 }).limit(50).lean();
  for (const rule of rules) {
    const condition = rule.triggerCondition || {};
    if (rule.triggerType === 'new_contact' && !isNewContact) continue;
    if (rule.triggerType === 'out_of_office') {
      const schedule = condition.schedule || {};
      const day = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][new Date().getDay()];
      if (schedule[day]?.enabled === false) continue;
      const now = new Date().toTimeString().slice(0, 5);
      if (schedule[day]?.start && schedule[day]?.end && now >= schedule[day].start && now <= schedule[day].end) continue;
    }
    if (rule.triggerType === 'button_reply' && String(condition.buttonPayload || '').trim() !== String(buttonPayload || messageText).trim()) continue;
    const keywords = Array.isArray(condition.keywords) ? condition.keywords : [condition.keyword || condition.text].filter(Boolean);
    if (['keyword', 'opt_out'].includes(rule.triggerType) && (!keywords.length || !keywords.some((keyword) => messageText.toLowerCase().includes(String(keyword).toLowerCase())))) continue;
    const action = rule.actionData || {};
    if (rule.actionType === 'multi_action') {
      for (const item of Array.isArray(action.actions) ? action.actions : []) {
        const itemData = item.action_data || item.actionData || {};
        if (['add_tag', 'tag_contact', 'set_field'].includes(item.action_type || item.actionType)) {
          const tag = String(itemData.tag || '').trim();
          if (tag) await WhatsAppContact.updateOne({ _id: contact._id, workspaceId: connection.workspaceId }, { $addToSet: { tags: tag } });
        }
      }
    }
    if (['add_tag', 'tag_contact'].includes(rule.actionType)) {
      const tag = String(action.tag || action.name || '').trim();
      if (tag) await WhatsAppContact.updateOne({ _id: contact._id, workspaceId: connection.workspaceId }, { $addToSet: { tags: tag } });
    }
    const replyAction = (Array.isArray(action.actions) ? action.actions : []).find((item) => ['reply_message', 'reply_text'].includes(item.action_type || item.actionType));
    const replyData = replyAction?.action_data || replyAction?.actionData || {};
    const reply = String(action.message || action.text || action.reply || replyData.message || replyData.text || '').trim();
    const templateName = String(action.templateName || action.template_name || replyData.templateName || replyData.template_name || '').trim();
    if (!reply && !templateName) continue;
    const idempotencyKey = `automation:${rule._id}:${conversation._id}:${inboundMessageId}`;
    const alreadySent = await WhatsAppMessage.findOne({ workspaceId: connection.workspaceId, idempotencyKey }).select('status').lean();
    if (alreadySent?.status === 'sent' || alreadySent?.status === 'delivered' || alreadySent?.status === 'read') { manualReplySent = true; break; }
    const payload = templateName ? { messaging_product: 'whatsapp', to: contact.phone, type: 'template', template: { name: templateName, language: { code: String(action.language || action.languageCode || 'en_US') } } } : { messaging_product: 'whatsapp', to: contact.phone, type: 'text', text: { preview_url: false, body: reply } };
    const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, { method: 'POST', headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error || !data.messages?.[0]?.id) continue;
    await WhatsAppMessage.create({ workspaceId: connection.workspaceId, conversationId: conversation._id, direction: 'outbound', type: templateName ? 'template' : 'text', templateName, templateLanguage: templateName ? String(action.language || action.languageCode || 'en_US') : '', text: reply || templateName, status: 'accepted', providerMessageId: data.messages[0].id, idempotencyKey });
    await WhatsAppConversation.updateOne({ _id: conversation._id, workspaceId: connection.workspaceId }, { $set: { lastMessageAt: new Date(), lastMessagePreview: reply || templateName } });
    await WhatsAppAutomation.updateOne({ _id: rule._id, workspaceId: connection.workspaceId }, { $inc: { executionCount: 1 }, $set: { lastExecutedAt: new Date() } });
    manualReplySent = true;
    break;
  }
  if (!manualReplySent && messageType === 'text' && messageText && contact) {
    await runWhatsAppAi({ connection, contact, conversation, incomingText: messageText, inboundMessageId }).catch((error) => {
      console.error('[WhatsApp] AI assistant failed:', error.message);
    });
  }
};

export const getOnboardingStatus = ErrorWrapper(async (req, res) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: workspaceId(req) }).lean();
  res.json({ success: true, data: publicConnection(connection) });
});

// Compatibility shape used by the legacy CRM settings pages. Keep this read
// endpoint workspace-scoped while exposing only the same non-secret metadata.
export const getIntegrationDetails = ErrorWrapper(async (req, res) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: workspaceId(req) }).lean();
  const user = await User.findById(workspaceId(req)).select('name email businessName avatar').lean();
  res.json({ success: true, data: { account: publicConnection(connection), connection: publicConnection(connection), business: user || {}, connected: connection?.status === 'connected' } });
});
export const getUserDetails = ErrorWrapper(async (req, res) => {
  const raw = String(req.query?.phone || '').trim();
  if (!raw) throw new ErrorHandler(400, 'phone is required');
  const phone = cleanPhone(raw.startsWith('+') ? raw : `+${raw.replace(/\D/g, '')}`);
  const contact = await WhatsAppContact.findOne({ workspaceId: workspaceId(req), phone }).lean();
  if (!contact) throw new ErrorHandler(404, 'WhatsApp contact not found');
  const conversation = await WhatsAppConversation.findOne({ workspaceId: workspaceId(req), contactId: contact._id }).lean();
  res.json({ success: true, data: { contact, conversation, conversationId: conversation?._id || null } });
});
export const subscribeWebhook = ErrorWrapper(async (req, res) => {
  const connection = await requireConnection(req);
  try {
    const data = await phoneGraph(connection, `${connection.wabaId}/subscribed_apps`, { method: 'POST', body: '{}' });
    await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { webhookStatus: 'subscribed', webhookError: '' } });
    res.json({ success: true, data });
  } catch (error) {
    await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { webhookStatus: 'error', webhookError: String(error.message || 'Webhook subscription failed').slice(0, 500) } });
    throw error;
  }
});
// The connections table is unique on phoneNumberId because inbound Meta webhooks
// are routed by phone number, while every read in this app assumes a single
// connection per workspace. Writing a phone number therefore has to satisfy
// both rules: the number is first handed over from whichever workspace still
// holds it, then this workspace's one record is upserted. Nothing is deleted —
// the losing record is disabled and its id is released so the unique index
// frees the number, which is what used to surface as E11000 on connect.
const claimPhoneNumberForWorkspace = async (phoneNumberId, workspace) => {
  const held = await WhatsAppConnection.findOne({ phoneNumberId, workspaceId: { $ne: workspace } }).select('_id workspaceId').lean();
  if (!held) return;
  console.warn(`[whatsapp] phone ${phoneNumberId} was held by workspace ${held.workspaceId}; releasing it for ${workspace}`);
  await WhatsAppConnection.updateOne(
    { _id: held._id },
    { $set: { status: 'disabled', phoneNumberId: `released_${phoneNumberId}_${Date.now()}`, webhookStatus: 'unknown', webhookError: 'Number reconnected under a different workspace' } },
  );
};
// Mongo does not make an upsert atomic against a unique index: two connects
// racing for the same number (or the same workspace) can land as E11000 in the
// gap between the claim above and the write below. Re-claim and retry once so
// the user gets a connection instead of a duplicate-key crash.
const retryOnDuplicateKey = async (phoneNumberId, workspace, write) => {
  try {
    return await write();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    await claimPhoneNumberForWorkspace(phoneNumberId, workspace);
    return write();
  }
};

export const addWhatsAppNumber = ErrorWrapper(async (req, res) => {
  const connection = await requireConnection(req);
  const accountId = String(req.params.accountId || '').trim();
  const numberId = String(req.body?.phoneNumberId || req.body?.phone_number_id || '').trim();
  if (!/^\d{6,30}$/.test(accountId) || accountId !== String(connection.wabaId)) throw new ErrorHandler(404, 'WhatsApp Business account not found');
  if (!/^\d{6,30}$/.test(numberId)) throw new ErrorHandler(400, 'Phone Number ID is invalid');
  const numbers = await phoneGraph(connection, `${accountId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating`);
  const selected = (numbers.data || []).find((item) => String(item.id) === numberId);
  if (!selected) throw new ErrorHandler(404, 'Phone number is not owned by this WhatsApp Business account');
  await claimPhoneNumberForWorkspace(numberId, workspaceId(req));
  const updated = await retryOnDuplicateKey(numberId, workspaceId(req), () => WhatsAppConnection.findOneAndUpdate({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { phoneNumberId: numberId, displayPhoneNumber: selected.display_phone_number || '', verifiedName: selected.verified_name || '', qualityRating: selected.quality_rating || '', status: 'connected', lastValidatedAt: new Date() } }, { new: true }));
  res.json({ success: true, data: publicConnection(updated) });
});

export const connectManually = ErrorWrapper(async (req, res) => {
  const token = String(req.body?.accessToken || req.body?.access_token || '').trim();
  const phoneNumberId = String(req.body?.phoneNumberId || req.body?.phone_number_id || '').trim();
  const wabaId = String(req.body?.wabaId || req.body?.waba_id || '').trim();
  if (token.length < 20) throw new ErrorHandler(400, 'A valid Meta access token is required');
  if (!/^\d{6,30}$/.test(phoneNumberId) || !/^\d{6,30}$/.test(wabaId)) {
    throw new ErrorHandler(400, 'Phone Number ID and WhatsApp Business Account ID must be numeric IDs');
  }

  const graphUrl = new URL(`https://graph.facebook.com/v24.0/${phoneNumberId}`);
  graphUrl.searchParams.set('fields', 'display_phone_number,verified_name,quality_rating');
  const graphResponse = await fetch(graphUrl, { signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${token}` } });
  const graphData = await graphResponse.json().catch(() => ({}));
  if (!graphResponse.ok || graphData.error) throw new ErrorHandler(400, graphData.error?.message || 'Meta could not validate this phone number');
  const wabaUrl = new URL(`https://graph.facebook.com/v24.0/${wabaId}/phone_numbers`);
  wabaUrl.searchParams.set('fields', 'id');
  const wabaResponse = await fetch(wabaUrl, { signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${token}` } });
  const wabaData = await wabaResponse.json().catch(() => ({}));
  const ownsPhone = Array.isArray(wabaData.data) && wabaData.data.some((number) => String(number.id) === phoneNumberId);
  if (!wabaResponse.ok || wabaData.error || !ownsPhone) throw new ErrorHandler(400, 'The WABA does not own the supplied phone number');

  await claimPhoneNumberForWorkspace(phoneNumberId, workspaceId(req));
  const connection = await retryOnDuplicateKey(phoneNumberId, workspaceId(req), () => WhatsAppConnection.findOneAndUpdate(
    { workspaceId: workspaceId(req) },
    {
      workspaceId: workspaceId(req), wabaId, phoneNumberId, accessToken: encryptSecret(token),
      displayPhoneNumber: graphData.display_phone_number || '', verifiedName: graphData.verified_name || '',
      qualityRating: graphData.quality_rating || '', status: 'connected', lastValidatedAt: new Date(),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ));
  res.json({ success: true, data: publicConnection(connection) });
});

const waAppId = () => String(process.env.WA_APP_ID || process.env.WHATSAPP_APP_ID || process.env.FB_APP_ID || '').trim();
const waAppSecret = () => String(process.env.WA_APP_SECRET || process.env.WHATSAPP_APP_SECRET || process.env.FB_APP_SECRET || '').trim();
// Explicit public base wins (local ngrok testing), then same-host like
// crm_server (x-forwarded-proto/host), then PUBLIC_API_URL. Deterministic —
const waRedirectUri = (req) => {
  const override = String(process.env.WA_OAUTH_CALLBACK_BASE || '').replace(/\/$/, '');
  if (override) return `${override}/api/whatsapp/onboarding/meta-callback`;
  if (req) {
    const protocol = req.headers?.['x-forwarded-proto'] || req.protocol;
    const host = req.headers?.['x-forwarded-host'] || req.get?.('host');
    if (protocol && host) return `${protocol}://${host}/api/whatsapp/onboarding/meta-callback`;
  }
  return `${String(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/whatsapp/onboarding/meta-callback`;
};
const waFrontendUrl = () => String(process.env.FRONTEND_URL || 'http://localhost:3000').split(',')[0].trim().replace(/\/$/, '');

// Shared exchange: code -> token -> WABA/phone discovery -> connect + webhook.
// Used by both the SDK popup callback (POST, JWT) and the classic OAuth
// redirect (GET, state token) so neither flow drifts.
const completeEmbeddedSignup = async ({ code, phoneNumberId, workspace, redirectUri }) => {
  const appId = waAppId();
  const appSecret = waAppSecret();
  if (!code) throw new ErrorHandler(400, 'Embedded Signup authorization code is required');
  if (!appId || !appSecret) throw new ErrorHandler(503, 'Embedded Signup is not configured');
  const tokenUrl = new URL('https://graph.facebook.com/v24.0/oauth/access_token'); tokenUrl.searchParams.set('client_id', appId); tokenUrl.searchParams.set('client_secret', appSecret); tokenUrl.searchParams.set('code', code);
  if (redirectUri) tokenUrl.searchParams.set('redirect_uri', redirectUri);
  const tokenResponse = await fetch(tokenUrl, { signal: AbortSignal.timeout(15000) }); const tokenData = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenData.access_token) throw new ErrorHandler(400, tokenData.error?.message || 'Embedded Signup token exchange failed');
  const appToken = `${appId}|${appSecret}`; const debugUrl = new URL('https://graph.facebook.com/debug_token'); debugUrl.searchParams.set('input_token', tokenData.access_token); debugUrl.searchParams.set('access_token', appToken);
  const debugResponse = await fetch(debugUrl, { signal: AbortSignal.timeout(15000) }); const debugData = await debugResponse.json().catch(() => ({}));
  if (!debugResponse.ok || debugData.error || !debugData.data?.is_valid) {
    console.error('[whatsapp] debug_token rejected:', JSON.stringify({ status: debugResponse.status, error: debugData.error }).slice(0, 300));
    throw new ErrorHandler(400, 'Facebook session invalid — please redo the signup and approve all permission boxes.');
  }
  const scopes = debugData.data?.granular_scopes || [];
  console.log('[whatsapp] granted scopes:', JSON.stringify(scopes.map((s) => ({ scope: s.scope, targets: (s.target_ids || []).length })).slice(0, 12)));
  const mgmt = scopes.find((item) => item.scope === 'whatsapp_business_management');
  if (!mgmt) throw new ErrorHandler(400, 'WhatsApp Business management permission was declined — redo signup and tick every permission box.');
  const wabaId = mgmt.target_ids?.[0];
  if (!wabaId) throw new ErrorHandler(400, 'No WhatsApp Business Account found — create one in Business Manager first, then retry.');
  const phoneUrl = new URL(`https://graph.facebook.com/v24.0/${wabaId}/phone_numbers`); phoneUrl.searchParams.set('fields', 'id,display_phone_number,verified_name,quality_rating');
  const phoneResponse = await fetch(phoneUrl, { signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${tokenData.access_token}` } }); const phoneData = await phoneResponse.json().catch(() => ({}));
  if (!phoneResponse.ok || phoneData.error || !Array.isArray(phoneData.data) || !phoneData.data.length) throw new ErrorHandler(400, phoneData.error?.message || 'No WhatsApp phone numbers were found');
  const selected = phoneData.data.find((item) => String(item.id) === String(phoneNumberId)) || phoneData.data[0];
  await claimPhoneNumberForWorkspace(String(selected.id), workspace);
  const connection = await retryOnDuplicateKey(String(selected.id), workspace, () => WhatsAppConnection.findOneAndUpdate({ workspaceId: workspace }, { workspaceId: workspace, wabaId: String(wabaId), phoneNumberId: String(selected.id), accessToken: encryptSecret(tokenData.access_token), displayPhoneNumber: selected.display_phone_number || '', verifiedName: selected.verified_name || '', qualityRating: selected.quality_rating || '', status: 'connected', lastValidatedAt: new Date(), webhookStatus: 'unknown', webhookError: '' }, { upsert: true, new: true, setDefaultsOnInsert: true }));
  try { const subscribeResponse = await fetch(`https://graph.facebook.com/v24.0/${wabaId}/subscribed_apps`, { method: 'POST', headers: { Authorization: `Bearer ${tokenData.access_token}`, 'Content-Type': 'application/json' }, body: '{}' }); if (subscribeResponse.ok) await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspace }, { $set: { webhookStatus: 'subscribed' } }); } catch { /* onboarding succeeds; status remains unknown for retry */ }
  return connection;
};

export const embeddedSignupCallback = ErrorWrapper(async (req, res) => {
  const connection = await completeEmbeddedSignup({
    code: String(req.body?.code || '').trim(),
    phoneNumberId: req.body?.phoneNumberId || req.body?.phone_number_id,
    workspace: workspaceId(req),
  });
  res.json({ success: true, data: publicConnection(connection) });
});

// Classic OAuth launch (no Embedded Signup config ID needed): the FE
// redirects the user to Meta with explicit scopes; Meta redirects back to
// the public callback below with ?code=&state=. Same pattern as Lead Ads.
export const getEmbeddedSignupAuthUrl = ErrorWrapper(async (req, res) => {
  const appId = waAppId();
  if (!appId) throw new ErrorHandler(503, 'Embedded Signup is not configured');
  if (!process.env.PUBLIC_API_URL) throw new ErrorHandler(503, 'PUBLIC_API_URL is not configured on the server');
  const state = jwt.sign({ u: String(req.user._id), w: String(workspaceId(req)) }, process.env.ACCESS_TOKEN_KEY, { expiresIn: '15m' });
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: waRedirectUri(req),
    scope: 'whatsapp_business_management,whatsapp_business_messaging,business_management',
    response_type: 'code',
    state,
  });
  res.json({ success: true, data: { auth_url: `https://www.facebook.com/v24.0/dialog/oauth?${params.toString()}` } });
});

// Public Meta redirect target (no JWT — tenancy comes from the signed state).
export const handleEmbeddedSignupOAuthCallback = async (req, res) => {
  const done = (query) => res.redirect(`${waFrontendUrl()}/dashboard/whatsapp/connect${query}`);
  try {
    if (req.query.error) return done(`?error=${encodeURIComponent(String(req.query.error_description || req.query.error).slice(0, 200))}`);
    const { code, state } = req.query;
    if (!code || !state) return done('?error=missing_code');
    let session;
    try {
      session = jwt.verify(String(state), process.env.ACCESS_TOKEN_KEY);
    } catch {
      return done('?error=expired_session');
    }
    const user = await User.findById(session.u).select('_id').lean();
    if (!user) return done('?error=unknown_user');
    await completeEmbeddedSignup({ code: String(code), workspace: session.w || String(user._id), redirectUri: waRedirectUri(req) });
    return done('?connected=1');
  } catch (error) {
    return done(`?error=${encodeURIComponent(String(error.message || 'signup_failed').slice(0, 200))}`);
  }
};

export const disconnect = ErrorWrapper(async (req, res) => {
  // Unlink: kill the credential + display bindings so a different WABA can
  // be linked next (reconnect upserts by workspace). Identifiers stay for
  // history joins; contacts, chats, and campaigns are untouched.
  await WhatsAppConnection.findOneAndUpdate(
    { workspaceId: workspaceId(req) },
    {
      $set: {
        status: 'disabled', accessToken: '',
        displayPhoneNumber: '', verifiedName: '', qualityRating: '',
        webhookStatus: 'unknown', webhookError: '', lastValidatedAt: null,
      },
    },
  );
  res.json({ success: true, data: publicConnection(null) });
});

export const listAccounts = ErrorWrapper(async (req, res) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: workspaceId(req) }).lean();
  res.json({ success: true, data: connection ? [publicConnection(connection)] : [] });
});

export const listWorkspaceMembers = ErrorWrapper(async (req, res) => {
  const workspace = workspaceId(req);
  const members = await User.find({ $or: [{ _id: workspace }, { workspaceId: workspace }] }).select('_id name email whatsappRole').sort({ name: 1 }).lean();
  res.json({ success: true, data: { members: members.map((member) => ({ ...member, whatsappRole: String(member._id) === String(workspace) ? 'owner' : (member.whatsappRole === 'owner' ? 'agent' : member.whatsappRole), id: String(member._id) })) } });
});

export const updateWorkspaceMemberRole = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.memberId)) throw new ErrorHandler(404, 'Workspace member not found');
  const role = String(req.body?.whatsappRole || req.body?.role || '').trim();
  if (!['admin', 'agent', 'read_only'].includes(role)) throw new ErrorHandler(400, 'Role must be admin, agent, or read_only');
  const workspace = workspaceId(req);
  if (String(req.params.memberId) === String(workspace)) throw new ErrorHandler(400, 'The workspace owner role cannot be changed');
  const member = await User.findOneAndUpdate({ _id: req.params.memberId, workspaceId: workspace }, { $set: { whatsappRole: role } }, { new: true, runValidators: true }).select('_id name email whatsappRole').lean();
  if (!member) throw new ErrorHandler(404, 'Workspace member not found');
  res.json({ success: true, data: { ...member, id: String(member._id) } });
});

export const getProfile = ErrorWrapper(async (req, res) => {
  const connection = await requireConnection(req);
  const url = `https://graph.facebook.com/v24.0/${connection.phoneNumberId}/whatsapp_business_profile?fields=about,address,description,email,vertical,websites,profile_picture_url`;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new ErrorHandler(502, data.error?.message || 'Business profile could not be loaded');
  const profile = data.data?.[0] || connection.businessProfile || {};
  res.json({ success: true, data: { ...publicConnection(connection), profile } });
});

export const requestOfficialBusinessAccount = ErrorWrapper(async (req, res) => {
  const connection = await requireConnection(req);
  const required = ['parent_business_or_brand', 'business_website_url', 'primary_country_of_operation', 'primary_language'];
  const payload = Object.fromEntries([...required, 'additional_supporting_information'].filter((key) => req.body?.[key] !== undefined).map((key) => [key, String(req.body[key]).trim().slice(0, 2000)]));
  if (required.some((key) => !payload[key])) throw new ErrorHandler(400, 'Business name, website, country, and language are required');
  try { payload.business_website_url = new URL(payload.business_website_url).toString(); } catch { throw new ErrorHandler(400, 'Business website URL is invalid'); }
  const links = Array.isArray(req.body?.supporting_links) ? req.body.supporting_links.map((link) => String(link).trim()).filter(Boolean).slice(0, 5) : [];
  for (const link of links) { try { payload.supporting_links = [...(payload.supporting_links || []), new URL(link).toString()]; } catch { throw new ErrorHandler(400, 'A supporting link is invalid'); } }
  const data = await phoneGraph(connection, `${connection.wabaId}/official_business_account`, { method: 'POST', body: JSON.stringify(payload) });
  await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { 'businessProfile.officialBusinessAccount': { ...payload, response: data, submittedAt: new Date() } } });
  res.status(201).json({ success: true, data });
});

export const uploadMedia = ErrorWrapper(async (req, res) => {
  const connection = await requireConnection(req);
  if (!req.file?.buffer?.length) throw new ErrorHandler(400, 'A media file is required');
  const allowed = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'audio/mpeg', 'audio/ogg', 'application/pdf'];
  if (!allowed.includes(req.file.mimetype)) throw new ErrorHandler(415, 'Unsupported media type');
  const maxBytes = req.file.mimetype.startsWith('image/') ? 5 * 1024 * 1024 : 10 * 1024 * 1024;
  if (req.file.size > maxBytes || req.file.buffer.length > maxBytes) throw new ErrorHandler(413, 'Media file exceeds the WhatsApp size limit');
  const filename = String(req.file.originalname || 'upload').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || 'upload';
  // Template headers need a header_handle from Meta's Resumable Upload API.
  // Regular message-media IDs are rejected by Meta with "Parameter value is not valid".
  if (req.path.includes('templates')) {
    if (!['image/jpeg', 'image/png', 'video/mp4'].includes(req.file.mimetype)) throw new ErrorHandler(415, 'Template headers support JPEG, PNG, or MP4 files');
    const appId = waAppId();
    if (!appId) throw new ErrorHandler(503, 'Template media upload is not configured on the server');
    const token = decryptSecret(connection.accessToken);
    const sessionResponse = await fetch(`https://graph.facebook.com/v24.0/${appId}/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_name: filename, file_length: req.file.buffer.length, file_type: req.file.mimetype }),
    });
    const session = await sessionResponse.json().catch(() => ({}));
    if (!sessionResponse.ok || session.error || !session.id) throw new ErrorHandler(502, session.error?.message || 'Template media upload session failed');
    const uploadResponse = await fetch(`https://graph.facebook.com/v24.0/${session.id}`, {
      method: 'POST',
      headers: { Authorization: `OAuth ${token}`, file_offset: '0', 'Content-Type': 'application/octet-stream' },
      body: req.file.buffer,
    });
    const uploaded = await uploadResponse.json().catch(() => ({}));
    if (!uploadResponse.ok || uploaded.error || !uploaded.h) throw new ErrorHandler(502, uploaded.error?.message || 'Template media upload failed');
    await WhatsAppMedia.findOneAndUpdate(
      { workspaceId: workspaceId(req), mediaId: uploaded.h },
      { workspaceId: workspaceId(req), phoneNumberId: connection.phoneNumberId, mediaId: uploaded.h, mimeType: req.file.mimetype, filename, purpose: 'template', data: req.file.buffer },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    res.status(201).json({ success: true, data: { id: uploaded.h, mediaId: uploaded.h, header_handle: uploaded.h, mimeType: req.file.mimetype, filename } });
    return;
  }
  const form = new FormData(); form.append('messaging_product', 'whatsapp'); form.append('type', req.file.mimetype); form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), filename);
  const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` }, body: form });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error || !data.id) throw new ErrorHandler(502, data.error?.message || 'Media upload failed');
  await WhatsAppMedia.findOneAndUpdate(
    { workspaceId: workspaceId(req), mediaId: data.id },
    { workspaceId: workspaceId(req), phoneNumberId: connection.phoneNumberId, mediaId: data.id, mimeType: req.file.mimetype, filename, purpose: req.path.includes('templates') ? 'template' : 'message' },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  res.status(201).json({ success: true, data: { id: data.id, mediaId: data.id, mimeType: req.file.mimetype, filename } });
});
// Lean queries return template header bytes as BSON Binary, not Buffer.
const storedBytes = (value) => {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value.length ? value : null;
  if (value.buffer && typeof value.length === 'function') { const bytes = Buffer.from(value.buffer); return bytes.length ? bytes : null; }
  if (Array.isArray(value.data)) { const bytes = Buffer.from(value.data); return bytes.length ? bytes : null; }
  return null;
};
export const downloadMedia = ErrorWrapper(async (req, res) => { const connection = await requireConnection(req); const handleKey = String(req.query?.handle || '').trim(); if (handleKey) { if (handleKey.length > 2000) throw new ErrorHandler(400, 'Media handle is invalid'); const stored = await WhatsAppMedia.findOne({ workspaceId: workspaceId(req), mediaId: handleKey }).lean(); const cached = storedBytes(stored?.data); if (!cached) throw new ErrorHandler(404, 'Header file is not stored. Re-upload the file to restore the preview.'); res.set('Content-Type', stored.mimeType || 'application/octet-stream'); if (stored.filename) res.set('Content-Disposition', `inline; filename="${stored.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`); res.send(cached); return; } const mediaId = String(req.params.mediaId || '').trim(); if (!mediaId || !/^[A-Za-z0-9_\-:]{3,300}$/.test(mediaId)) throw new ErrorHandler(400, 'Media ID is invalid'); const media = await WhatsAppMedia.findOne({ workspaceId: workspaceId(req), mediaId }).lean(); if (!media) throw new ErrorHandler(404, 'Media not found'); const cached = storedBytes(media.data); if (cached) { res.set('Content-Type', media.mimeType || 'application/octet-stream'); if (media.filename) res.set('Content-Disposition', `inline; filename="${media.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`); res.send(cached); return; } const metadata = await phoneGraph(connection, mediaId); if (!metadata.url) throw new ErrorHandler(502, 'WhatsApp media URL is unavailable'); let mediaUrl; try { mediaUrl = new URL(metadata.url); } catch { throw new ErrorHandler(502, 'WhatsApp media URL is invalid'); } const host = mediaUrl.hostname.toLowerCase(); if (!(host === 'graph.facebook.com' || host === 'mmg.whatsapp.net' || host === 'lookaside.fbsbx.com' || host.endsWith('.fbcdn.net'))) throw new ErrorHandler(502, 'WhatsApp media URL host is not trusted'); const response = await fetch(mediaUrl, { signal: AbortSignal.timeout(20000), headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` } }); if (!response.ok) throw new ErrorHandler(502, 'WhatsApp media download failed'); const contentLength = Number(response.headers.get('content-length') || 0); if (contentLength > 25 * 1024 * 1024) throw new ErrorHandler(413, 'Media is too large to download'); const buffer = Buffer.from(await response.arrayBuffer()); if (buffer.length > 25 * 1024 * 1024) throw new ErrorHandler(413, 'Media is too large to download'); res.set('Content-Type', media.mimeType || response.headers.get('content-type') || 'application/octet-stream'); if (media.filename) res.set('Content-Disposition', `inline; filename="${media.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`); res.send(buffer); });
export const getWhatsAppShortLink = ErrorWrapper(async (req, res) => {
  const connection = await requirePhoneConnection(req);
  const digits = String(connection.displayPhoneNumber || '').replace(/\D/g, '');
  if (!digits) throw new ErrorHandler(404, 'Connected phone number is unavailable');
  // wa.me needs no Meta call; QR codes are best-effort (the message_qr_codes
  // edge does not exist in v24.0 and must never fail this endpoint).
  let qrCodes = [];
  try {
    const qrResponse = await phoneGraph(connection, `${connection.phoneNumberId}/message_qr_codes`);
    qrCodes = qrResponse.data || [];
  } catch { /* QR list unavailable; short link below still works */ }
  let qrCode = '';
  const imageUrl = qrCodes.find((item) => item.qr_code_image_url)?.qr_code_image_url;
  if (imageUrl && /^https:\/\//i.test(imageUrl)) {
    try {
      const image = await fetch(imageUrl, { signal: AbortSignal.timeout(8000) });
      const contentLength = Number(image.headers.get('content-length') || 0);
      if (image.ok && (!contentLength || contentLength <= 2 * 1024 * 1024)) {
        const buffer = Buffer.from(await image.arrayBuffer());
        if (buffer.length <= 2 * 1024 * 1024) qrCode = `data:${image.headers.get('content-type') || 'image/png'};base64,${buffer.toString('base64')}`;
      }
    } catch { /* QR image is an enhancement; the deep-link list remains usable. */ }
  }
  const shortLink = `https://wa.me/${digits}`;
  res.json({ success: true, data: { shortLink, short_link: shortLink, qrCode, qr_code: qrCode, phoneNumberId: connection.phoneNumberId, displayPhoneNumber: connection.displayPhoneNumber, qrCodes } });
});

export const updateProfile = ErrorWrapper(async (req, res) => {
  const connection = req.params.numberId ? await requirePhoneConnection(req) : await requireConnection(req);
  const allowed = ['about', 'address', 'description', 'email', 'vertical', 'websites'];
  const profile = Object.fromEntries(allowed.filter((key) => req.body?.[key] !== undefined).map((key) => [key, req.body[key]]));
  if (typeof profile.websites === 'string') profile.websites = profile.websites.split(',').map((site) => site.trim()).filter(Boolean);
  if (req.file) {
    if (!['image/jpeg', 'image/png'].includes(req.file.mimetype)) throw new ErrorHandler(415, 'Profile picture must be a JPEG or PNG');
    const form = new FormData(); form.append('messaging_product', 'whatsapp'); form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || 'profile.jpg');
    const uploadResponse = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` }, body: form });
    const uploadData = await uploadResponse.json().catch(() => ({}));
    if (!uploadResponse.ok || uploadData.error || !uploadData.id) throw new ErrorHandler(502, uploadData.error?.message || 'Profile picture upload failed');
    profile.profile_picture_handle = uploadData.id;
  }
  if (!Object.keys(profile).length) throw new ErrorHandler(400, 'At least one business profile field is required');
  const response = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/whatsapp_business_profile`, { method: 'POST', headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', ...profile }) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new ErrorHandler(502, data.error?.message || 'Business profile could not be updated');
  await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { businessProfile: profile } });
  res.json({ success: true, data: { profile, meta: data } });
});

export const getPhoneNumberSettings = ErrorWrapper(async (req, res) => {
  const connection = await requirePhoneConnection(req);
  const data = await phoneGraph(connection, `${connection.phoneNumberId}/settings`);
  res.json({ success: true, data });
});
export const updatePhoneNumberSettings = ErrorWrapper(async (req, res) => {
  const connection = await requirePhoneConnection(req);
  const allowed = ['calling', 'conversational_automation', 'data_localization', 'data_localization_region', 'messaging_product', 'webhook_configuration'];
  const payload = Object.fromEntries(allowed.filter((key) => req.body?.[key] !== undefined).map((key) => [key, req.body[key]]));
  if (!Object.keys(payload).length) throw new ErrorHandler(400, 'At least one phone setting is required');
  if (Object.keys(payload).length > 1 && !payload.data_localization_region && !payload.messaging_product) throw new ErrorHandler(400, 'Meta accepts one phone feature setting per request');
  const data = await phoneGraph(connection, `${connection.phoneNumberId}/settings`, { method: 'POST', body: JSON.stringify(payload) });
  res.json({ success: true, data });
});
export const registerWhatsAppNumber = ErrorWrapper(async (req, res) => {
  const connection = await requirePhoneConnection(req); const pin = String(req.body?.pin || '').trim();
  if (!/^\d{6}$/.test(pin)) throw new ErrorHandler(400, 'A six-digit PIN is required');
  const payload = { messaging_product: 'whatsapp', pin };
  if (req.body?.backup !== undefined) payload.backup = Boolean(req.body.backup);
  if (req.body?.data_localization_region) payload.data_localization_region = String(req.body.data_localization_region).slice(0, 32);
  const data = await phoneGraph(connection, `${connection.phoneNumberId}/register`, { method: 'POST', body: JSON.stringify(payload) });
  await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { registrationPin: encryptSecret(pin) } });
  res.json({ success: true, data });
});
export const deregisterWhatsAppNumber = ErrorWrapper(async (req, res) => { const connection = await requirePhoneConnection(req); const data = await phoneGraph(connection, `${connection.phoneNumberId}/deregister`, { method: 'POST', body: '{}' }); res.json({ success: true, data }); });
export const requestWhatsAppVerificationCode = ErrorWrapper(async (req, res) => { const connection = await requirePhoneConnection(req); const method = String(req.body?.code_method || 'SMS').toUpperCase(); if (!['SMS', 'VOICE'].includes(method)) throw new ErrorHandler(400, 'code_method must be SMS or VOICE'); const language = String(req.body?.language || 'en').slice(0, 16); const data = await phoneGraph(connection, `${connection.phoneNumberId}/request_code`, { method: 'POST', body: JSON.stringify({ code_method: method, language }) }); res.json({ success: true, data }); });
export const updateWhatsAppPin = ErrorWrapper(async (req, res) => { const connection = await requirePhoneConnection(req); const pin = String(req.body?.pin || '').trim(); if (!/^\d{6}$/.test(pin)) throw new ErrorHandler(400, 'A six-digit PIN is required'); await WhatsAppConnection.updateOne({ _id: connection._id, workspaceId: workspaceId(req) }, { $set: { registrationPin: encryptSecret(pin) } }); res.json({ success: true, data: { saved: true } }); });
export const getWhatsAppQrDeepLinks = ErrorWrapper(async (req, res) => {
  const connection = await requirePhoneConnection(req);
  try {
    const data = await phoneGraph(connection, `${connection.phoneNumberId}/message_qr_codes`);
    res.json({ success: true, data: data.data || [] });
  } catch {
    // Dead edge in v24.0 — empty list, not a page-killing error.
    res.json({ success: true, data: [] });
  }
});
export const createWhatsAppQrDeepLink = ErrorWrapper(async (req, res) => { const connection = await requirePhoneConnection(req); const payload = { prefilled_message: String(req.body?.prefilled_message || '').slice(0, 1024), code: String(req.body?.code || '').trim() }; if (!payload.code) throw new ErrorHandler(400, 'QR code is required'); const data = await phoneGraph(connection, `${connection.phoneNumberId}/message_qr_codes`, { method: 'POST', body: JSON.stringify(payload) }); res.status(201).json({ success: true, data }); });

export const listContacts = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 25, 1), 100);
  const search = String(req.query.search || '').trim();
  const filter = { workspaceId: workspaceId(req) };
  if (search) filter.$or = [{ name: new RegExp(escapeRegex(search), 'i') }, { phone: new RegExp(escapeRegex(search), 'i') }];
  if (req.query.status && ['active', 'blocked'].includes(String(req.query.status))) filter.status = String(req.query.status);
  if (req.query.source) filter.source = String(req.query.source).trim().slice(0, 80);
  if (req.query.tag) filter.tags = String(req.query.tag).trim().slice(0, 80);
  if (req.query.assignedTo) {
    const assignedTo = String(req.query.assignedTo);
    const conversations = await WhatsAppConversation.find({ workspaceId: workspaceId(req), assignedTo: assignedTo === 'unassigned' ? null : assignedTo }).select('contactId').lean();
    filter._id = { $in: conversations.map((conversation) => conversation.contactId) };
  }
  const [items, total] = await Promise.all([
    WhatsAppContact.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WhatsAppContact.countDocuments(filter),
  ]);
  res.json({ success: true, data: { contacts: items, items, total, page, totalPages: Math.ceil(total / limit), pages: Math.ceil(total / limit) } });
});

export const captureMarketingLead = ErrorWrapper(async (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  const name = String(req.body?.name || '').trim().slice(0, 160);
  const email = String(req.body?.email || '').trim().slice(0, 254);
  const contact = await WhatsAppContact.findOneAndUpdate(
    { workspaceId: workspaceId(req), phone },
    { $set: { ...(name ? { name } : {}), ...(email ? { email } : {}), source: 'whatsapp_marketing' }, $setOnInsert: { workspaceId: workspaceId(req), phone } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId: workspaceId(req), contactId: contact._id },
    { $setOnInsert: { workspaceId: workspaceId(req), contactId: contact._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  let campaign = null;
  if (req.body?.campaignId) {
    if (!mongoose.isValidObjectId(req.body.campaignId)) throw new ErrorHandler(400, 'Campaign ID is invalid');
    campaign = await WhatsAppCampaign.findOne({ _id: req.body.campaignId, workspaceId: workspaceId(req), isDeleted: { $ne: true } }).select('_id name').lean();
    if (!campaign) throw new ErrorHandler(404, 'Campaign not found');
  }
  res.status(201).json({ success: true, data: { contact, conversation, campaign, source: 'whatsapp_marketing' } });
});

export const createConversation = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const phone = cleanPhone(req.body?.phone);
  const existingContact = await WhatsAppContact.findOne({ workspaceId: workspaceId(req), phone }).select('_id').lean();
  const existed = Boolean(existingContact && await WhatsAppConversation.exists({ workspaceId: workspaceId(req), contactId: existingContact._id }));
  const contact = await WhatsAppContact.findOneAndUpdate(
    { workspaceId: workspaceId(req), phone },
    { $set: { ...(typeof req.body?.name === 'string' ? { name: req.body.name.trim() } : {}) }, $setOnInsert: { workspaceId: workspaceId(req), phone } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId: workspaceId(req), contactId: contact._id },
    { $setOnInsert: { workspaceId: workspaceId(req), contactId: contact._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  res.status(existed ? 200 : 201).json({ success: true, existed, data: { ...conversation.toObject(), contactPhone: contact.phone, contactName: contact.name, status: 'active', assignedTo: conversation.assignedTo || null } });
});

export const sendStandaloneMessage = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const message = String(req.body?.message || '');
  const templateName = String(req.body?.templateName || '').trim();
  const mediaId = String(req.body?.mediaId || '').trim();
  if (!message.trim() && !templateName && !mediaId) throw new ErrorHandler(400, 'Message, template, or media is required');
  const campaignId = req.body?.campaignId || null;
  if (campaignId && (!mongoose.isValidObjectId(campaignId) || !(await WhatsAppCampaign.exists({ _id: campaignId, workspaceId: workspaceId(req), isDeleted: { $ne: true } })))) throw new ErrorHandler(400, 'Campaign not found');
  const phone = cleanPhone(req.body?.to);
  const contact = await WhatsAppContact.findOneAndUpdate(
    { workspaceId: workspaceId(req), phone },
    { $setOnInsert: { workspaceId: workspaceId(req), phone } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId: workspaceId(req), contactId: contact._id },
    { $setOnInsert: { workspaceId: workspaceId(req), contactId: contact._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return sendMessage({ ...req, params: { ...req.params, id: conversation._id.toString() }, body: { ...req.body, text: message, templateName } }, res);
});

export const searchAndCreateConversation = createConversation;

export const assignConversation = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const assignedTo = req.body?.userId || null;
  const conversationFilter = await resolveConversation(req, req.params.id);
  if (!conversationFilter) throw new ErrorHandler(404, 'Conversation not found');
  if (assignedTo && (!mongoose.isValidObjectId(assignedTo) || !(await User.exists({ _id: assignedTo, $or: [{ workspaceId: workspaceId(req) }, { _id: workspaceId(req) }] })))) throw new ErrorHandler(400, 'Assigned user not found');
  const conversation = await WhatsAppConversation.findOneAndUpdate({ _id: conversationFilter._id, workspaceId: workspaceId(req) }, { assignedTo }, { new: true }).populate('assignedTo', 'name email').lean();
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  broadcastWorkspaceToClients(workspaceId(req), { type: 'whatsapp.conversation.assigned', conversationId: String(conversation._id), assignedTo: conversation.assignedTo || null });
  res.json({ success: true, data: conversation });
});

export const getConversationCampaigns = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const conversation = await resolveConversation(req, req.params.id);
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  const messageCampaigns = await WhatsAppMessage.find({ workspaceId: workspaceId(req), conversationId: conversation._id, campaignId: { $ne: null } }).distinct('campaignId');
  const campaigns = await WhatsAppCampaign.find({
    workspaceId: workspaceId(req),
    isDeleted: { $ne: true },
    $or: [{ contactIds: conversation.contactId }, { _id: { $in: messageCampaigns } }],
  }).sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: campaigns.map((campaign) => ({
    ...campaign,
    id: campaign._id,
    total: campaign.stats?.total || 0,
    sent: campaign.stats?.sent || 0,
    delivered: campaign.stats?.delivered || 0,
    read: campaign.stats?.read || 0,
    failed: campaign.stats?.failed || 0,
    replies: campaign.stats?.replies || 0,
  })) });
});

const WHATSAPP_CHAT_MESSAGE_FIELDS = '_id direction type text status createdAt mediaId mediaType mediaCaption templateName campaignId error idempotencyKey providerMessageId content';

export const searchMessages = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const conversation = await resolveConversation(req, req.params.id);
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  const query = String(req.query.query || req.query.q || '').trim();
  if (!query) return res.json({ success: true, data: [] });
  const messages = await WhatsAppMessage.find({ workspaceId: workspaceId(req), conversationId: conversation._id, text: new RegExp(escapeRegex(query), 'i') })
    .select(WHATSAPP_CHAT_MESSAGE_FIELDS)
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.json({ success: true, data: messages });
});

export const searchAllMessages = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const query = String(req.query.query || req.query.q || '').trim();
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 100);
  const offset = Math.max(Number.parseInt(req.query.offset, 10) || ((Math.max(Number.parseInt(req.query.page, 10) || 1, 1) - 1) * limit), 0);
  if (!query) return res.json({ success: true, data: { messages: [], total: 0, page: 1, limit, offset, totalPages: 0 } });
  const filter = { workspaceId: workspaceId(req), text: new RegExp(escapeRegex(query), 'i') };
  const [messages, total] = await Promise.all([
    WhatsAppMessage.find(filter).populate('conversationId').sort({ createdAt: -1 }).skip(offset).limit(limit).lean(),
    WhatsAppMessage.countDocuments(filter),
  ]);
  res.json({ success: true, data: { messages, total, page: Math.floor(offset / limit) + 1, limit, offset, totalPages: Math.ceil(total / limit) } });
});

export const createContact = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const phone = cleanPhone(req.body?.phone);
  const update = {};
  if (req.body?.name !== undefined) { if (typeof req.body.name !== 'string') throw new ErrorHandler(400, 'Name must be text'); update.name = req.body.name.trim(); }
  if (req.body?.email !== undefined) { if (typeof req.body.email !== 'string') throw new ErrorHandler(400, 'Email must be text'); update.email = req.body.email.trim(); }
  if (req.body?.company !== undefined) { if (typeof req.body.company !== 'string') throw new ErrorHandler(400, 'Company must be text'); update.company = req.body.company.trim(); }
  if (req.body?.tags !== undefined) { if (!Array.isArray(req.body.tags) || req.body.tags.some((tag) => typeof tag !== 'string')) throw new ErrorHandler(400, 'Tags must be an array of text values'); update.tags = req.body.tags; }
  let contact;
  try {
    contact = await WhatsAppContact.findOneAndUpdate(
      { workspaceId: workspaceId(req), phone },
      { ...(Object.keys(update).length ? { $set: update } : {}), $setOnInsert: { workspaceId: workspaceId(req), phone } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    contact = await WhatsAppContact.findOne({ workspaceId: workspaceId(req), phone });
  }
  if (!contact) throw new ErrorHandler(409, 'Contact creation conflicted; please retry');
  let conversation;
  try {
    conversation = await WhatsAppConversation.findOneAndUpdate(
      { workspaceId: workspaceId(req), contactId: contact._id },
      { $setOnInsert: { workspaceId: workspaceId(req), contactId: contact._id } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    conversation = await WhatsAppConversation.findOne({ workspaceId: workspaceId(req), contactId: contact._id });
  }
  if (!conversation) throw new ErrorHandler(409, 'Conversation creation conflicted; please retry');
  res.status(201).json({ success: true, data: { contact, conversationId: conversation._id } });
});

export const updateContact = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Contact not found');
  const update = {};
  if (req.body?.name !== undefined) { if (typeof req.body.name !== 'string') throw new ErrorHandler(400, 'Name must be text'); update.name = req.body.name.trim(); }
  if (req.body?.email !== undefined) { if (typeof req.body.email !== 'string') throw new ErrorHandler(400, 'Email must be text'); update.email = req.body.email.trim(); }
  if (req.body?.company !== undefined) { if (typeof req.body.company !== 'string') throw new ErrorHandler(400, 'Company must be text'); update.company = req.body.company.trim(); }
  if (req.body?.phone !== undefined) update.phone = cleanPhone(req.body.phone);
  if (req.body?.status !== undefined) { if (!['active', 'blocked'].includes(req.body.status)) throw new ErrorHandler(400, 'Status is invalid'); update.status = req.body.status; }
  if (req.body?.tags !== undefined) { if (!Array.isArray(req.body.tags) || req.body.tags.some((tag) => typeof tag !== 'string')) throw new ErrorHandler(400, 'Tags must be an array of text values'); update.tags = [...new Set(req.body.tags.map((tag) => tag.trim()).filter(Boolean))]; }
  if (req.body?.source !== undefined) { if (typeof req.body.source !== 'string') throw new ErrorHandler(400, 'Source must be text'); update.source = req.body.source.trim(); }
  let contact;
  try {
    contact = await WhatsAppContact.findOneAndUpdate({ _id: req.params.id, workspaceId: workspaceId(req) }, { $set: update }, { new: true, runValidators: true }).lean();
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'That phone number already belongs to a contact');
    throw error;
  }
  if (!contact) throw new ErrorHandler(404, 'Contact not found');
  res.json({ success: true, data: contact });
});

export const deleteContact = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Contact not found');
  const contact = await WhatsAppContact.findOneAndDelete({ _id: req.params.id, workspaceId: workspaceId(req) }).lean();
  if (!contact) throw new ErrorHandler(404, 'Contact not found');
  res.json({ success: true, data: { deleted: true, id: contact._id } });
});

export const getContactStats = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const [summary] = await WhatsAppContact.aggregate([
    { $match: { workspaceId: workspaceId(req) } },
    { $group: { _id: null, total: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } }, blocked: { $sum: { $cond: [{ $eq: ['$status', 'blocked'] }, 1, 0] } } } },
    { $project: { _id: 0, total: 1, active: 1, blocked: 1 } },
  ]);
  res.json({ success: true, data: summary || { total: 0, active: 0, blocked: 0 } });
});

export const exportContacts = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const escapeCsv = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  res.status(200).type('text/csv').set('Content-Disposition', `attachment; filename="whatsapp-contacts-${Date.now()}.csv"`);
  res.write(['phone', 'name', 'email', 'tags', 'status', 'lead_source', 'company'].map(escapeCsv).join(',') + '\n');
  const cursor = WhatsAppContact.find({ workspaceId: workspaceId(req) }).sort({ updatedAt: -1 }).select('phone name email status source company tags').lean().cursor();
  for await (const contact of cursor) {
    res.write([contact.phone, contact.name, contact.email, Array.isArray(contact.tags) ? contact.tags.join(', ') : '', contact.status, contact.source, contact.company].map(escapeCsv).join(',') + '\n');
  }
  res.end();
});

export const bulkImportContacts = ErrorWrapper(async (req, res) => {
  if (!req.file) throw new ErrorHandler(400, 'No file uploaded');
  const importingUser = await User.findById(req.user._id).select('defaultCountryCode').lean();
  const defaultCountryCode = importingUser?.defaultCountryCode || '91';
  let rows;
  try { const workbook = XLSX.read(req.file.buffer, { type: 'buffer' }); const sheet = workbook.Sheets[workbook.SheetNames[0]]; rows = XLSX.utils.sheet_to_json(sheet, { defval: '' }); } catch (error) { throw new ErrorHandler(400, `Error parsing file: ${error.message}`); }
  if (!Array.isArray(rows) || !rows.length) throw new ErrorHandler(400, 'Contacts must be a non-empty array');
  if (rows.length > 5000) throw new ErrorHandler(413, 'Import is limited to 5,000 contacts per request');
  const errors = []; const importedPhones = []; let imported = 0; let updated = 0;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    try {
      if (!row || typeof row !== 'object') throw new ErrorHandler(400, 'Row must be an object');
      const rawPhone = row.phone ?? row.mobile ?? row.whatsapp ?? row.Phone ?? row.Mobile ?? row['Mobile Number'] ?? row['Phone Number'];
      const phone = normalizePhoneNumber(rawPhone, defaultCountryCode);
      if (!phone) throw new ErrorHandler(400, 'Phone number is invalid');
      const update = {};
      const name = row.name ?? row.Name ?? row.wa_name;
      const email = row.email ?? row.Email;
      const status = row.status ?? row.Status;
      if (name !== undefined) update.name = String(name).trim();
      if (email !== undefined) update.email = String(email).trim();
      if (row.company !== undefined || row.company_name !== undefined || row.Company !== undefined) update.company = String(row.company ?? row.company_name ?? row.Company).trim();
      if (row.secondary_mobile !== undefined || row['Secondary Mobile'] !== undefined) update.secondaryMobile = String(row.secondary_mobile ?? row['Secondary Mobile']).trim();
      if (row.occupation !== undefined || row.Occupation !== undefined) update.occupation = String(row.occupation ?? row.Occupation).trim();
      if (status !== undefined) { const normalizedStatus = String(status).trim().toLowerCase(); if (!['active', 'blocked'].includes(normalizedStatus)) throw new ErrorHandler(400, 'Status is invalid'); update.status = normalizedStatus; }
      if (row.source !== undefined || row.lead_source !== undefined || row['Lead Source'] !== undefined) update.source = String(row.source ?? row.lead_source ?? row['Lead Source']).trim();
      if (row.tags !== undefined) update.tags = Array.isArray(row.tags) ? row.tags.map(String).map((tag) => tag.trim()).filter(Boolean) : String(row.tags).split(',').map((tag) => tag.trim()).filter(Boolean);
      const existing = await WhatsAppContact.exists({ workspaceId: workspaceId(req), phone });
      await WhatsAppContact.findOneAndUpdate({ workspaceId: workspaceId(req), phone }, { $set: update, $setOnInsert: { workspaceId: workspaceId(req), phone } }, { upsert: true, setDefaultsOnInsert: true });
      importedPhones.push(phone);
      if (existing) updated += 1; else imported += 1;
    } catch (error) { errors.push({ row: index + 1, message: error.message || 'Invalid contact' }); }
  }
  if (req.body?.groupId && importedPhones.length) {
    if (!mongoose.isValidObjectId(req.body.groupId)) throw new ErrorHandler(400, 'Group ID is invalid');
    const group = await WhatsAppGroup.findOne({ _id: req.body.groupId, workspaceId: workspaceId(req) });
    if (!group) throw new ErrorHandler(404, 'Group not found');
    const contacts = await WhatsAppContact.find({ workspaceId: workspaceId(req), phone: { $in: importedPhones } }).select('_id phone').lean();
    const existing = new Set(group.members.map((member) => String(member.memberId || member.phone)));
    for (const contact of contacts) if (!existing.has(String(contact._id)) && !existing.has(contact.phone)) group.members.push({ memberId: contact._id, phone: contact.phone });
    await group.save();
  }
  res.status(200).json({ success: true, data: { imported, updated, failed: errors.length, errors } });
});

const findContact = async (req) => {
  await requireConnection(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Contact not found');
  const contact = await WhatsAppContact.findOne({ _id: req.params.id, workspaceId: workspaceId(req) });
  if (!contact) throw new ErrorHandler(404, 'Contact not found');
  if (!Array.isArray(contact.notes)) contact.notes = contact.notes ? [{ note: String(contact.notes), addedBy: null, createdAt: contact.updatedAt || new Date(), updatedAt: contact.updatedAt || new Date() }] : [];
  return contact;
};

export const listContactNotes = ErrorWrapper(async (req, res) => {
  const contact = await findContact(req);
  res.json({ success: true, data: contact.notes || [] });
});

export const addContactNote = ErrorWrapper(async (req, res) => {
  const contact = await findContact(req);
  if (typeof req.body?.note !== 'string') throw new ErrorHandler(400, 'Note must be text');
  const note = req.body.note.trim();
  if (!note) throw new ErrorHandler(400, 'Note is required');
  contact.notes.push({ _id: new mongoose.Types.ObjectId(), note, addedBy: req.user._id, createdAt: new Date(), updatedAt: new Date() });
  await contact.save();
  res.status(201).json({ success: true, data: contact.notes[contact.notes.length - 1] });
});

export const updateContactNote = ErrorWrapper(async (req, res) => {
  const contact = await findContact(req);
  if (!mongoose.isValidObjectId(req.params.noteId)) throw new ErrorHandler(404, 'Note not found');
  if (typeof req.body?.note !== 'string') throw new ErrorHandler(400, 'Note must be text');
  const note = req.body.note.trim();
  if (!note) throw new ErrorHandler(400, 'Note is required');
  const target = contact.notes.find((item) => String(item?._id) === req.params.noteId);
  if (!target) throw new ErrorHandler(404, 'Note not found');
  target.note = note; target.updatedAt = new Date();
  await contact.save();
  res.json({ success: true, data: target });
});

export const deleteContactNote = ErrorWrapper(async (req, res) => {
  const contact = await findContact(req);
  if (!mongoose.isValidObjectId(req.params.noteId)) throw new ErrorHandler(404, 'Note not found');
  const index = contact.notes.findIndex((item) => String(item?._id) === req.params.noteId);
  if (index < 0) throw new ErrorHandler(404, 'Note not found');
  contact.notes.splice(index, 1);
  await contact.save();
  res.json({ success: true, data: { deleted: true, id: req.params.noteId } });
});

export const listChats = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const filter = { workspaceId: workspaceId(req) };
  if (req.query.search) { const expression = new RegExp(escapeRegex(String(req.query.search).trim()), 'i'); const contacts = await WhatsAppContact.find({ workspaceId: workspaceId(req), $or: [{ name: expression }, { phone: expression }, { email: expression }] }).select('_id').lean(); filter.$or = [{ contactId: { $in: contacts.map((contact) => contact._id) } }, { lastMessagePreview: expression }]; }
  if (req.query.assignedTo === 'unassigned') filter.assignedTo = null;
  else if (req.query.assignedTo && mongoose.isValidObjectId(req.query.assignedTo)) filter.assignedTo = req.query.assignedTo;
  if (String(req.query.unreadOnly || '') === 'true') filter.unreadCount = { $gt: 0 };
  const [conversations, total] = await Promise.all([
    WhatsAppConversation.find(filter).populate('contactId').sort({ lastMessageAt: -1, updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WhatsAppConversation.countDocuments(filter),
  ]);
  res.json({ success: true, data: { conversations, chats: conversations, total, page, totalPages: Math.ceil(total / limit) } });
});

export const getConversation = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const conversation = await resolveConversation(req, req.params.id);
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  const item = await WhatsAppConversation.findOne({ _id: conversation._id, workspaceId: workspaceId(req) }).populate('contactId').populate('assignedTo', 'name email').lean();
  if (!item) throw new ErrorHandler(404, 'Conversation not found');
  res.json({ success: true, data: { ...item, id: item._id } });
});

export const searchConversations = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const query = String(req.query.query || req.query.q || '').trim();
  if (!query) return res.json({ success: true, data: { conversations: [], total: 0, page: 1, totalPages: 0 } });
  const expression = new RegExp(escapeRegex(query), 'i');
  const contacts = await WhatsAppContact.find({ workspaceId: workspaceId(req), $or: [{ name: expression }, { phone: expression }, { email: expression }] }).select('_id').lean();
  const messages = await WhatsAppMessage.find({ workspaceId: workspaceId(req), text: expression }).select('conversationId').lean();
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const filter = { workspaceId: workspaceId(req), $or: [{ contactId: { $in: contacts.map((contact) => contact._id) } }, { _id: { $in: messages.map((message) => message.conversationId) } }, { lastMessagePreview: expression }] };
  const [conversations, total] = await Promise.all([
    WhatsAppConversation.find(filter).populate('contactId').sort({ lastMessageAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WhatsAppConversation.countDocuments(filter),
  ]);
  res.json({ success: true, data: { conversations, total, page, totalPages: Math.ceil(total / limit) } });
});

export const listMessages = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const conversation = await resolveConversation(req, req.params.id);
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  const messages = await WhatsAppMessage.find({ conversationId: conversation._id, workspaceId: workspaceId(req) })
    .select(WHATSAPP_CHAT_MESSAGE_FIELDS)
    .sort({ createdAt: 1 })
    .lean();
  res.json({ success: true, data: messages });
});

export const sendMessage = ErrorWrapper(async (req, res) => {
  const connection = await requireConnection(req);
  const conversation = await resolveConversation(req, req.params.id);
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  const contact = await WhatsAppContact.findOne({ _id: conversation.contactId, workspaceId: workspaceId(req) }).select('phone').lean();
  if (!contact) throw new ErrorHandler(409, 'Conversation contact is missing');
  const rawText = String(req.body?.text ?? req.body?.message ?? '');
  const text = rawText.trim();
  const templateName = String(req.body?.templateName || '').trim();
  const mediaId = String(req.body?.mediaId || '').trim();
  const mediaType = String(req.body?.mediaType || '').trim().toLowerCase();
  const mediaCaption = String(req.body?.mediaCaption || '').trim();
  const flowId = String(req.body?.flowId || req.body?.flow_id || '').trim();
  if (!text && !templateName && !mediaId && !flowId) throw new ErrorHandler(400, 'Message text, template, media, or Flow is required');
  if (mediaId && !['image', 'video', 'audio', 'document'].includes(mediaType)) throw new ErrorHandler(400, 'A valid media type is required');
  if (mediaId && !(await WhatsAppMedia.exists({ workspaceId: workspaceId(req), mediaId }))) throw new ErrorHandler(403, 'Media does not belong to this workspace');
  const templateLanguage = String(req.body?.templateLanguage || 'en_US');
  let messageCategory = 'service';
  let flow;
  if (flowId) {
    if (!mongoose.isValidObjectId(flowId)) throw new ErrorHandler(400, 'Flow ID is invalid');
    flow = await WhatsAppFlow.findOne({ _id: flowId, workspaceId: workspaceId(req), status: 'PUBLISHED' }).select('metaId description').lean();
    if (!flow?.metaId) throw new ErrorHandler(409, 'The selected Flow is not published');
  }
  if (!templateName && !isWindowOpen(conversation.lastInboundAt)) throw new ErrorHandler(409, 'The WhatsApp customer-service window has expired; send an approved template instead');
  let templateComponents = Array.isArray(req.body?.components) ? req.body.components : [];
  if (templateName) {
    const approved = await WhatsAppTemplate.findOne({ workspaceId: workspaceId(req), wabaId: connection.wabaId, name: templateName, language: templateLanguage, status: 'APPROVED' }).lean();
    if (!approved) throw new ErrorHandler(400, 'Template is not approved for the connected WhatsApp account');
    messageCategory = ['marketing', 'utility', 'authentication'].includes(String(approved.category || '').toLowerCase()) ? String(approved.category).toLowerCase() : 'service';
    if (!templateComponents.length) {
      const body = Array.isArray(approved.components) ? approved.components.find((component) => String(component?.type || '').toUpperCase() === 'BODY') : null;
      const variables = rawText.split(',').map((value) => value.trim()).filter(Boolean);
      const required = countTemplateVars(body?.text);
      templateComponents = variables.length && required ? [{ type: 'body', parameters: variables.map((value) => ({ type: 'text', text: value })) }] : [];
    }
    const body = Array.isArray(approved.components) ? approved.components.find((component) => String(component?.type || '').toUpperCase() === 'BODY') : null;
    const required = countTemplateVars(body?.text);
    const supplied = Array.isArray(templateComponents) ? templateComponents.find((component) => String(component?.type || '').toLowerCase() === 'body')?.parameters?.length || 0 : 0;
    if (required && supplied < required) throw new ErrorHandler(400, `Template requires ${required} body variable${required === 1 ? '' : 's'}`);
  }
  const campaignId = req.body?.campaignId || null;
  if (campaignId && !mongoose.isValidObjectId(campaignId)) throw new ErrorHandler(400, 'Campaign ID is invalid');
  if (campaignId && !(await WhatsAppCampaign.exists({ _id: campaignId, workspaceId: workspaceId(req), isDeleted: { $ne: true } }))) throw new ErrorHandler(400, 'Campaign not found');
  const key = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim();
  let message;
  if (key) {
    const existing = await WhatsAppMessage.findOne({ workspaceId: workspaceId(req), idempotencyKey: key }).lean();
    if (existing) {
      if (String(existing.conversationId) !== String(conversation._id) || existing.text !== rawText || String(existing.campaignId || '') !== String(campaignId || '') || existing.templateName !== templateName || existing.templateLanguage !== templateLanguage || existing.flowId !== flowId || JSON.stringify(existing.templateComponents || []) !== JSON.stringify(templateComponents)) throw new ErrorHandler(409, 'Idempotency key was already used for another message');
      if (!['retryable', 'failed'].includes(existing.status)) return res.status(existing.status === 'queued' ? 202 : 200).json({ success: true, data: existing, duplicate: true });
      message = existing;
    }
  }
  if (!message) {
    try {
      message = await WhatsAppMessage.create({ workspaceId: workspaceId(req), conversationId: conversation._id, campaignId, direction: 'outbound', type: templateName ? 'template' : (flowId ? 'interactive' : (mediaId ? mediaType : 'text')), category: messageCategory, templateName, templateLanguage: templateName ? templateLanguage : '', templateComponents: templateName ? templateComponents : [], flowId, mediaId, mediaType, mediaCaption, content: flowId ? { type: 'flow', action: { parameters: { flow_id: flow.metaId, flow_cta: 'Open form' } } } : null, text: rawText, status: 'queued', idempotencyKey: key || undefined });
    } catch (error) {
      if (error?.code !== 11000 || !key) throw error;
      message = await WhatsAppMessage.findOne({ workspaceId: workspaceId(req), idempotencyKey: key }).lean();
      if (!message || String(message.conversationId) !== String(conversation._id) || message.text !== rawText || String(message.campaignId || '') !== String(campaignId || '') || message.templateName !== templateName || message.templateLanguage !== templateLanguage || message.flowId !== flowId || JSON.stringify(message.templateComponents || []) !== JSON.stringify(templateComponents)) throw new ErrorHandler(409, 'Idempotency key was already used for another message');
      if (!['retryable', 'failed'].includes(message.status)) return res.status(message.status === 'queued' ? 202 : 200).json({ success: true, data: message, duplicate: true });
    }
  }
  try {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 15000);
    const graphResponse = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(message.templateName ? { messaging_product: 'whatsapp', recipient_type: 'individual', to: contact.phone, type: 'template', template: { name: message.templateName, language: { code: message.templateLanguage || 'en_US' }, ...(Array.isArray(message.templateComponents) && message.templateComponents.length ? { components: message.templateComponents } : {}) } } : message.flowId ? { messaging_product: 'whatsapp', recipient_type: 'individual', to: contact.phone, type: 'interactive', interactive: { type: 'flow', body: { text: message.text || 'Please fill out this form.' }, action: { name: 'flow', parameters: { flow_message_version: '3', flow_token: `flow_${message.flowId}`, flow_id: String(message.content?.action?.parameters?.flow_id || message.flowId), flow_cta: message.content?.action?.parameters?.flow_cta || 'Open form', mode: 'published' } } } } : message.mediaId ? { messaging_product: 'whatsapp', recipient_type: 'individual', to: contact.phone, type: message.mediaType, [message.mediaType]: { id: message.mediaId, ...(message.mediaCaption ? { caption: message.mediaCaption } : {}) } } : { messaging_product: 'whatsapp', recipient_type: 'individual', to: contact.phone, type: 'text', text: { preview_url: false, body: text } }),
      signal: abortController.signal,
    });
    clearTimeout(timeout);
    const graphData = await graphResponse.json().catch(() => ({}));
    if (!graphResponse.ok || graphData.error) {
      const reason = graphData.error?.message || 'Meta rejected the message';
      await WhatsAppMessage.updateOne({ _id: message._id }, { status: 'failed', error: reason });
      // Keep the inbox preview honest: a failed send still shows up instead
      // of "No messages yet".
      await WhatsAppConversation.updateOne({ _id: conversation._id }, { lastMessageAt: message.createdAt, lastMessagePreview: `⚠ ${templateName || text}`.slice(0, 140) });
      throw new ErrorHandler(502, reason);
    }
    const providerMessageId = graphData.messages?.[0]?.id || '';
    if (!providerMessageId) {
      await WhatsAppMessage.updateOne({ _id: message._id }, { status: 'failed', error: 'Meta did not return a message id' });
      await WhatsAppConversation.updateOne({ _id: conversation._id }, { lastMessageAt: message.createdAt, lastMessagePreview: `⚠ ${templateName || text}`.slice(0, 140) });
      throw new ErrorHandler(502, 'WhatsApp provider returned no message id');
    }
    await WhatsAppMessage.updateOne({ _id: message._id, status: { $in: ['queued', 'sending'] } }, { status: 'accepted', providerMessageId });
    const sentMessage = await WhatsAppMessage.findById(message._id).select(WHATSAPP_CHAT_MESSAGE_FIELDS).lean();
    if (flowId) await WhatsAppFlowLog.updateOne({ workspaceId: workspaceId(req), messageId: providerMessageId, flowId }, { $setOnInsert: { workspaceId: workspaceId(req), messageId: providerMessageId, flowId, customerPhone: contact.phone, sentAt: new Date() } }, { upsert: true });
    await WhatsAppConversation.updateOne({ _id: conversation._id }, { lastMessageAt: message.createdAt, lastMessagePreview: text });
    broadcastWorkspaceToClients(workspaceId(req), { type: 'whatsapp.message.created', conversationId: String(conversation._id), message: sentMessage });
    return res.status(201).json({ success: true, data: sentMessage });
  } catch (error) {
    if (error instanceof ErrorHandler) throw error;
    await WhatsAppMessage.updateOne({ _id: message._id }, { status: 'retryable', error: error.message || 'Meta request outcome is unknown' });
    throw new ErrorHandler(502, 'WhatsApp provider request outcome is unknown; retry is safe with the same idempotency key');
  }
});

export const markChatRead = ErrorWrapper(async (req, res) => {
  await requireConnection(req);
  const conversation = await resolveConversation(req, req.params.id);
  if (!conversation) throw new ErrorHandler(404, 'Conversation not found');
  const result = await WhatsAppConversation.updateOne({ _id: conversation._id, workspaceId: workspaceId(req) }, { unreadCount: 0 });
  if (!result.matchedCount) throw new ErrorHandler(404, 'Conversation not found');
  broadcastWorkspaceToClients(workspaceId(req), { type: 'whatsapp.conversation.read', conversationId: String(conversation._id) });
  res.json({ success: true, data: { unreadCount: 0 } });
});

const validSignature = (req) => {
  const secret = String(process.env.WHATSAPP_APP_SECRET || process.env.FB_APP_SECRET || '').trim();
  const supplied = String(req.headers['x-hub-signature-256'] || '');
  return verifyWhatsAppWebhookSignature(req.rawBody, supplied, secret);
};
const refreshCampaignStats = async (workspaceIdValue, campaignId) => {
  if (!campaignId) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const campaign = await WhatsAppCampaign.findOne({ _id: campaignId, workspaceId: workspaceIdValue, isDeleted: { $ne: true } }).select('statsRevision').lean();
    if (!campaign) return;
    const [stats] = await WhatsAppMessage.aggregate([
      { $match: { workspaceId: workspaceIdValue, campaignId, direction: 'outbound' } },
      { $group: { _id: null, total: { $sum: 1 }, sent: { $sum: { $cond: [{ $in: ['$status', ['accepted', 'sent', 'delivered', 'read']] }, 1, 0] } }, delivered: { $sum: { $cond: [{ $in: ['$status', ['delivered', 'read']] }, 1, 0] } }, read: { $sum: { $cond: [{ $eq: ['$status', 'read'] }, 1, 0] } }, failed: { $sum: { $cond: [{ $eq: ['$status', 'failed'] }, 1, 0] } } } },
    ]);
    const result = await WhatsAppCampaign.updateOne({ _id: campaignId, workspaceId: workspaceIdValue, isDeleted: { $ne: true }, statsRevision: campaign.statsRevision || 0 }, { $set: { 'stats.total': stats?.total || 0, 'stats.sent': stats?.sent || 0, 'stats.delivered': stats?.delivered || 0, 'stats.read': stats?.read || 0, 'stats.failed': stats?.failed || 0 }, $inc: { statsRevision: 1 } });
    if (result.modifiedCount) return;
  }
};
const statusRank = { queued: 0, sending: 0, accepted: 1, retryable: 1, sent: 2, failed: 3, delivered: 4, read: 5 };

const syncAttemptStatus = async (providerReference, nextStatus, statusError, statusTimestamp) => {
  if (!providerReference || !nextStatus) return;
  const timestamp = Number(statusTimestamp) ? new Date(Number(statusTimestamp) * 1000) : new Date();
  const patch = {
    status: nextStatus,
    ...(nextStatus === 'delivered' ? { deliveredAt: timestamp } : {}),
    ...(nextStatus === 'read' ? { readAt: timestamp } : {}),
    ...(statusError ? { error: statusError } : {}),
  };
  await CaOperationAttempt.updateMany(
    { providerReference },
    { $set: patch }
  ).catch((err) => console.error('[WhatsApp] Attempt status sync error:', err.message));
};

export const ingestMirroredWebhook = ErrorWrapper(async (req, res) => {
  const body = req.body || {};
  const entries = Array.isArray(body.entry) ? body.entry : [];
  let imported = 0;
  let updated = 0;

  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const phoneNumberId = String(value.metadata?.phone_number_id || '');
      if (!phoneNumberId) continue;
      const connection = await WhatsAppConnection.findOne({ phoneNumberId, status: 'connected' }).select('_id workspaceId phoneNumberId wabaId');
      if (!connection) throw new ErrorHandler(404, 'Connected WhatsApp number was not found for this workspace');

      for (const message of value.messages || []) {
        if (!message.id || !message.from) continue;
        if (await WhatsAppMessage.exists({ workspaceId: connection.workspaceId, providerMessageId: message.id })) continue;
        const phone = `+${String(message.from).replace(/\D/g, '')}`;
        const profileName = value.contacts?.find((contact) => String(contact.wa_id || '').replace(/\D/g, '') === phone.slice(1))?.profile?.name;
        const contact = await WhatsAppContact.findOneAndUpdate(
          { workspaceId: connection.workspaceId, phone },
          { $setOnInsert: { workspaceId: connection.workspaceId, phone }, ...(profileName ? { $set: { name: profileName } } : {}) },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
        const conversation = await WhatsAppConversation.findOneAndUpdate(
          { workspaceId: connection.workspaceId, contactId: contact._id },
          { $setOnInsert: { workspaceId: connection.workspaceId, contactId: contact._id } },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
        const type = message.type || 'text';
        const media = type && typeof message[type] === 'object' ? message[type] : null;
        const text = message.text?.body || media?.caption || message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || '';
        const timestamp = Number(message.timestamp) ? new Date(Number(message.timestamp) * 1000) : new Date();
        const stored = await WhatsAppMessage.create({
          workspaceId: connection.workspaceId,
          conversationId: conversation._id,
          direction: 'inbound',
          type,
          category: 'service',
          text,
          mediaId: media?.id || '',
          mediaType: ['image', 'video', 'audio', 'document'].includes(type) ? type : '',
          mediaCaption: media?.caption || '',
          content: ['interactive', 'button', 'location', 'contacts', 'order', 'reaction'].includes(type) ? message[type] : null,
          status: 'delivered',
          providerMessageId: message.id,
          createdAt: timestamp,
        });
        await WhatsAppConversation.updateOne({ _id: conversation._id, workspaceId: connection.workspaceId }, {
          $set: { lastMessageAt: timestamp, lastMessagePreview: text || `[${type}]`, lastInboundAt: timestamp },
          $inc: { unreadCount: 1 },
        });
        broadcastWorkspaceToClients(connection.workspaceId, { type: 'whatsapp.message.created', conversationId: String(conversation._id), message: stored.toObject() });
        imported += 1;
      }

      for (const status of value.statuses || []) {
        if (!status?.id || !['sent', 'delivered', 'read', 'failed'].includes(status.status)) continue;
        const statusError = status.errors?.[0]?.error_data?.details || status.errors?.[0]?.title;
        await syncAttemptStatus(status.id, status.status, statusError, status.timestamp);
        const current = await WhatsAppMessage.findOne({ workspaceId: connection.workspaceId, providerMessageId: status.id }).select('_id status campaignId error').lean();
        if (!current) continue;
        if (current.status === status.status) {
          if (status.status === 'failed' && statusError && statusError !== current.error) {
            await WhatsAppMessage.updateOne({ _id: current._id, status: 'failed' }, { $set: { error: statusError } });
            broadcastWorkspaceToClients(connection.workspaceId, { type: 'whatsapp.message.status', providerMessageId: status.id, status: 'failed', campaignId: current.campaignId || null });
          }
          continue;
        }
        if (current.status === 'failed' || (statusRank[status.status] || 0) < (statusRank[current.status] || 0)) continue;
        const item = await WhatsAppMessage.findOneAndUpdate(
          { _id: current._id, status: current.status },
          { $set: { status: status.status, ...(statusError ? { error: statusError } : {}) } },
          { new: true },
        ).lean();
        if (!item) continue;
        broadcastWorkspaceToClients(connection.workspaceId, { type: 'whatsapp.message.status', providerMessageId: status.id, status: status.status, campaignId: item.campaignId || null });
        try { await refreshCampaignStats(connection.workspaceId, item.campaignId); } catch (error) { console.error('[WhatsApp] Campaign metric refresh failed:', error.message); }
        updated += 1;
      }
    }
  }
  res.json({ success: true, data: { imported, updated } });
});

export const verifyWebhook = (req, res) => {
  const configuredToken = String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();
  if (!configuredToken || String(req.query['hub.verify_token'] || '') !== configuredToken) return res.sendStatus(403);
  return res.status(200).send(String(req.query['hub.challenge'] || ''));
};

export const receiveWebhook = ErrorWrapper(async (req, res) => {
  if (!validSignature(req)) throw new ErrorHandler(401, 'Invalid WhatsApp webhook signature');
  const eventHash = crypto.createHash('sha256').update(req.rawBody).digest('hex');
  const phoneNumberId = String(req.body?.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id || '');
  const previous = await WhatsAppWebhookEvent.findOne({ eventHash }).lean();
  if (previous?.status === 'processed') return res.sendStatus(200);
  if (previous?.status === 'processing' && Date.now() - new Date(previous.updatedAt).getTime() < 120000) return res.sendStatus(200);
  if (previous?.status === 'failed' || previous?.status === 'processing') {
    await WhatsAppWebhookEvent.updateOne({ eventHash, status: previous.status }, { $set: { status: 'processing', phoneNumberId, error: '' }, $inc: { attempts: 1 } });
  } else try {
    await WhatsAppWebhookEvent.create({ eventHash, phoneNumberId, status: 'processing', attempts: 1 });
  } catch (error) {
    if (error?.code === 11000) return res.sendStatus(200);
    throw error;
  }
  res.once('finish', () => {
    if (res.statusCode >= 400) WhatsAppWebhookEvent.updateOne({ eventHash }, { $set: { status: 'failed', error: `HTTP ${res.statusCode}` } }).catch((error) => console.error('[WhatsApp] webhook audit update failed:', error.message));
  });
  const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
  for (const entry of entries) {
    for (const change of (entry.changes || [])) {
      const value = change.value || {};
      const phoneNumberId = value.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      // +accessToken is mandatory: the field is select:false and every
      // downstream send decrypts it (missing token surfaced as a misleading
      // "Malformed secret envelope" on AI replies).
      const connection = await WhatsAppConnection.findOne({ phoneNumberId, status: 'connected' }).select('+accessToken');
      if (!connection) continue;
      for (const message of (value.messages || [])) {
        if (!message.id || !message.from) continue;
        const inboundMedia = message.type && typeof message[message.type] === 'object' ? message[message.type] : null;
        const inboundText = message.text?.body || inboundMedia?.caption || message.interactive?.button_reply?.title || message.interactive?.list_reply?.title || '';
        const existingMessage = await WhatsAppMessage.exists({ workspaceId: connection.workspaceId, providerMessageId: message.id });
        if (existingMessage) continue;
        const phone = `+${String(message.from).replace(/\D/g, '')}`;
        const contactExisted = await WhatsAppContact.exists({ workspaceId: connection.workspaceId, phone });
        const contact = await WhatsAppContact.findOneAndUpdate(
          { workspaceId: connection.workspaceId, phone },
          { $setOnInsert: { workspaceId: connection.workspaceId, phone, source: 'whatsapp' }, ...(value.contacts?.[0]?.profile?.name ? { $set: { name: value.contacts[0].profile.name } } : {}) },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
        const conversation = await WhatsAppConversation.findOneAndUpdate(
          { workspaceId: connection.workspaceId, contactId: contact._id },
          { $setOnInsert: { workspaceId: connection.workspaceId, contactId: contact._id } },
          { upsert: true, new: true, setDefaultsOnInsert: true },
        );
        try {
          const inboundStored = await WhatsAppMessage.create({ workspaceId: connection.workspaceId, conversationId: conversation._id, direction: 'inbound', type: message.type || 'text', category: 'service', text: inboundText, mediaId: inboundMedia?.id || '', mediaType: ['image', 'video', 'audio', 'document'].includes(message.type) ? message.type : '', mediaCaption: inboundMedia?.caption || '', content: ['interactive', 'button', 'location', 'contacts', 'order', 'reaction'].includes(message.type) ? message[message.type] : null, status: 'delivered', providerMessageId: message.id });
          broadcastWorkspaceToClients(connection.workspaceId, { type: 'whatsapp.message.created', conversationId: String(conversation._id), message: inboundStored.toObject() });
        } catch (error) {
          if (error?.code === 11000) continue;
          throw error;
        }
        const campaignReply = await WhatsAppMessage.findOne({ workspaceId: connection.workspaceId, conversationId: conversation._id, direction: 'outbound', campaignId: { $ne: null } }).sort({ createdAt: -1 }).select('campaignId').lean();
        if (campaignReply?.campaignId) await WhatsAppCampaign.updateOne({ _id: campaignReply.campaignId, workspaceId: connection.workspaceId, isDeleted: { $ne: true } }, { $inc: { 'stats.replies': 1 } });
        if (inboundMedia?.id && ['image', 'video', 'audio', 'document'].includes(message.type)) {
          await WhatsAppMedia.findOneAndUpdate({ workspaceId: connection.workspaceId, mediaId: String(inboundMedia.id) }, { $set: { phoneNumberId: connection.phoneNumberId, mimeType: String(inboundMedia.mime_type || ''), filename: String(inboundMedia.filename || ''), purpose: 'inbound' }, $setOnInsert: { workspaceId: connection.workspaceId, mediaId: String(inboundMedia.id), caStatus: 'pending', caAttempts: 0 } }, { upsert: true, setDefaultsOnInsert: true });
          // Runs after the 200 is effectively queued; keep it off the webhook path.
          void handleCaInboundMedia({ connection, contact, conversation, message }).catch((error) => console.error('[CA] inbound document handling failed:', error.message));
        }
        await WhatsAppConversation.updateOne(
          { _id: conversation._id },
          { $set: { lastMessageAt: new Date(Number(message.timestamp || 0) * 1000 || Date.now()), lastMessagePreview: inboundText || `[${message.type || 'message'}]`, lastInboundAt: new Date() }, $inc: { unreadCount: 1 } },
        );
        const buttonPayload = message.interactive?.button_reply?.id || message.interactive?.button_reply?.title || message.button?.text || '';
        if (['text', 'button', 'interactive'].includes(message.type) && inboundText) {
          void logCaInboundText({ connection, contact, message }).catch(() => undefined);
          await runInboundAutomations(connection, contact, conversation, inboundText, message.id, message.type, buttonPayload, !contactExisted);
        }
      }
      for (const status of (value.statuses || [])) {
        if (!status || typeof status !== 'object' || typeof status.id !== 'string' || !status.id.trim() || typeof status.status !== 'string') continue;
        const nextStatus = ['sent', 'delivered', 'read', 'failed'].includes(status.status) ? status.status : null;
        if (nextStatus) {
          const statusError = status.errors?.[0]?.error_data?.details || status.errors?.[0]?.title;
          await syncAttemptStatus(status.id, nextStatus, statusError, status.timestamp);
          const current = await WhatsAppMessage.findOne({ workspaceId: connection.workspaceId, providerMessageId: status.id }).select('status campaignId').lean();
          if (!current || current.status === 'failed' || (statusRank[nextStatus] || 0) < (statusRank[current.status] || 0)) continue;
          const updated = await WhatsAppMessage.findOneAndUpdate({ workspaceId: connection.workspaceId, providerMessageId: status.id, status: current.status }, { status: nextStatus, ...(statusError ? { error: statusError } : {}) }, { new: true }).select('campaignId').lean();
          if (updated) broadcastWorkspaceToClients(connection.workspaceId, { type: 'whatsapp.message.status', providerMessageId: status.id, status: nextStatus, campaignId: updated.campaignId || null });
          try { await refreshCampaignStats(connection.workspaceId, updated?.campaignId); } catch (error) { console.error('[WhatsApp] Campaign metric refresh failed:', error.message); }
        }
      }
    }
  }
  await WhatsAppWebhookEvent.updateOne({ eventHash }, { $set: { status: 'processed', processedAt: new Date(), error: '' } });
  res.sendStatus(200);
});
