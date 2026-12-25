import CaClient from '../models/CaClient.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import User from '../models/User.js';
import { launchCall } from '../controllers/telephonyController.js';
import { buildLog, humanDocList, missingDocs } from './caCore.js';
import { whatsappGate } from './caConsent.js';
import { sendOutboundTemplateMessage } from './whatsappOutbound.js';

const ensureConversation = async (workspaceId, phone, name) => {
  const contact = await WhatsAppContact.findOneAndUpdate(
    { workspaceId, phone },
    { $setOnInsert: { workspaceId, phone, source: 'ca' }, ...(name ? { $set: { name } } : {}) },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  const conversation = await WhatsAppConversation.findOneAndUpdate(
    { workspaceId, contactId: contact._id },
    { $setOnInsert: { workspaceId, contactId: contact._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
  return { contact, conversation };
};

export const sendCaDocReminder = async ({ owner, client, settings, now = new Date(), deps = {} }) => {
  const launch = deps.launchCall || launchCall;
  const sendTemplate = deps.sendTemplate || sendOutboundTemplateMessage;
  const gate = deps.gate || whatsappGate;
  const getConnection = deps.getConnection || (() => WhatsAppConnection.findOne({ workspaceId: owner, status: 'connected' }).select('+accessToken').lean());
  const getConversation = deps.ensureConversation || ensureConversation;
  const persistReminder = deps.persistReminder || ((sentBy) => CaClient.updateOne(
    { _id: client._id, owner },
    { $set: { 'reminderConfig.lastRemindedAt': now }, $push: { logs: buildLog('system', 'reminder', `Document reminder sent by ${sentBy}`) } },
  ));
  const missing = missingDocs(client);
  if (!missing.length) return { sent: false, reason: 'complete' };

  const channels = settings.channel === 'both' ? ['whatsapp', 'voice'] : [settings.channel || 'whatsapp'];
  let whatsapp = false;
  let voice = false;
  let blocked = '';

  if (channels.includes('whatsapp')) {
    const templateName = client.templateOverrides?.docReminder?.name || settings.templates?.docReminder?.name || '';
    const language = client.templateOverrides?.docReminder?.language || settings.templates?.docReminder?.language || 'en';
    const permission = await gate({ client, workspaceId: owner, templateName, templateLanguage: language });
    if (!permission.ok) {
      blocked = permission.reason;
    } else if (templateName) {
      const connection = await getConnection();
      if (connection) {
        const { contact, conversation } = await getConversation(owner, client.phone, client.name);
        const message = await sendTemplate({
          connection,
          contact,
          conversation,
          templateName: permission.templateName || templateName,
          templateLanguage: permission.templateLanguage || language,
          bodyParams: [client.name, humanDocList(missing, settings.customDocTypes)],
          idempotencyKey: `ca-reminder:${client._id}:${now.toISOString().slice(0, 10)}`,
        });
        whatsapp = Boolean(message && (message.providerMessageId || message._id));
      }
    }
  }

  if (channels.includes('voice') && settings.voiceAgentId) {
    const ownerUser = deps.getOwnerUser ? await deps.getOwnerUser() : await User.findById(owner).select('name email').lean();
    if (ownerUser) {
      try {
        await launch({
          user: ownerUser,
          agent_id: settings.voiceAgentId,
          phone_number: client.phone,
          source: 'ca-reminder',
          dynamicData: { ca_client_id: String(client._id), client_name: client.name, missing_documents: humanDocList(missing, settings.customDocTypes), purpose: 'document reminder' },
        });
        voice = true;
      } catch (error) {
        console.error('[CA] reminder call failed:', error.message);
      }
    }
  }

  if (!whatsapp && !voice) return { sent: false, reason: blocked || (channels.includes('whatsapp') ? 'no-template' : 'no-channel') };
  const sentBy = [whatsapp && 'WhatsApp', voice && 'voice call'].filter(Boolean).join(' and ');
  await persistReminder(sentBy);
  return { sent: true, whatsapp, voice };
};
