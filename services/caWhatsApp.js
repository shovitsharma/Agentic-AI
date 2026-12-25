// Bridges WhatsApp activity into the CA workspace: a client's inbound document
// is classified, verified, stored privately and filed on their document vault;
// their messages are logged on the client timeline. Only clients already
// created in the CA pipeline are touched.
import CaClient from '../models/CaClient.js';
import CaSettings from '../models/CaSettings.js';
import CaEngagement from '../models/CaEngagement.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import WhatsAppMedia from '../models/WhatsAppMedia.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import { allowedDocTypes, buildLog, docLabel, hasReceivedDoc, missingDocs } from './caCore.js';
import { notifyCa } from './caNotify.js';
import { CA_CLASSIFIER_MODEL, classifyCaDocument } from './caClassifier.js';
import { buildDocReply, resolveExpectedDocs, resolvePendingDocs, verifyInboundDoc, whatsappFileInfo } from './caDocVerify.js';
import { sendOutboundTextMessage } from './whatsappOutbound.js';
import { uploadCaDocument } from './caStorage.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import { publishOperationEvent } from './caOperationEngine.js';

const TRUSTED_MEDIA_HOSTS = ['graph.facebook.com', 'mmg.whatsapp.net', 'lookaside.fbsbx.com'];
const STALE_PROCESSING_MS = 10 * 60_000;
const SWEEP_WINDOW_MS = 7 * 24 * 60 * 60_000;
const MAX_ATTEMPTS = 3;
const UNSUPPORTED_MEDIA = new Set(['audio', 'video']);

const upper = (value) => String(value || '').trim().toUpperCase();

export const fetchInboundMedia = async (connection, mediaId) => {
  const token = decryptSecret(connection.accessToken);
  const metaResponse = await fetch(`https://graph.facebook.com/v24.0/${mediaId}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
  const meta = await metaResponse.json().catch(() => ({}));
  if (!metaResponse.ok || meta.error || !meta.url) return null;
  let url;
  try {
    url = new URL(meta.url);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!TRUSTED_MEDIA_HOSTS.includes(host) && !host.endsWith('.fbcdn.net')) return null;
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) return null;
  return { buffer: Buffer.from(await response.arrayBuffer()), mimeType: String(meta.mime_type || '') };
};

const pickEngagement = (engagements, client, docType) => engagements.find((item) => (item.requiredDocs || []).some((doc) => upper(doc) === upper(docType)))
  || engagements.find((item) => item.service === client.serviceType)
  || (engagements.length === 1 ? engagements[0] : null);

const startMedia = async (workspaceId, mediaId) => {
  const claimed = await WhatsAppMedia.findOneAndUpdate(
    { workspaceId, mediaId: String(mediaId), caStatus: { $in: ['pending', 'failed'] } },
    { $set: { caStatus: 'processing' }, $inc: { caAttempts: 1 } },
    { new: true },
  );
  if (claimed) return claimed;
  // No row at all (unit tests / legacy): process without status tracking.
  return WhatsAppMedia.exists({ workspaceId, mediaId: String(mediaId) }) ? null : {};
};

const finishMedia = async (workspaceId, mediaId, status, extra = {}) => {
  await WhatsAppMedia.updateOne(
    { workspaceId, mediaId: String(mediaId) },
    { $set: { caStatus: status, caProcessedAt: new Date(), ...extra } },
  ).catch(() => undefined);
};

const applyVerification = (decision, storageFailed) => {
  if (!storageFailed) return decision.verification;
  return {
    ...decision.verification,
    status: 'storage_failed',
    reason: `File could not be stored. ${decision.verification.reason || ''}`.slice(0, 300),
  };
};

const notificationText = ({ client, decision, docType, customDocTypes, pending }) => {
  const label = docLabel(docType, customDocTypes);
  const pendingLabel = pending.slice(0, 3).map((doc) => docLabel(doc, customDocTypes)).join(', ');
  if (decision.replyKind === 'identity_mismatch') return `${label} from ${client.name} does not match their saved ID; document rejected`;
  if (decision.replyKind === 'unrecognized') return `Unreadable document received from ${client.name} on WhatsApp`;
  if (decision.verification.status === 'unexpected') return `${label} (not requested) received from ${client.name}${pendingLabel ? `; still pending ${pendingLabel}` : ''}`;
  if (decision.verification.status === 'needs_review') return `${label} received from ${client.name}; needs review`;
  return `${label} received from ${client.name} on WhatsApp`;
};

export const handleCaInboundMedia = async ({ connection, contact, conversation, message, classify = classifyCaDocument, send = sendOutboundTextMessage, fetchMedia = fetchInboundMedia, upload = uploadCaDocument }) => {
  const mediaType = String(message?.type || '');
  const inbound = message?.[mediaType];
  const mediaId = inbound?.id;
  if (!mediaId) return null;
  const workspaceId = connection.workspaceId;

  const mediaRow = await startMedia(workspaceId, mediaId);
  if (!mediaRow) return null;

  try {
    if (UNSUPPORTED_MEDIA.has(mediaType)) {
      await finishMedia(workspaceId, mediaId, 'skipped', { caError: `unsupported ${mediaType} message` });
      return null;
    }

    const client = await CaClient.findOne({ owner: workspaceId, phone: contact.phone });
    if (!client) {
      await finishMedia(workspaceId, mediaId, 'skipped', { caError: 'not a CA client' });
      return null;
    }
    const settings = await CaSettings.findOne({ owner: workspaceId }).select('customDocTypes').lean();
    const customDocTypes = settings?.customDocTypes || [];

    const file = await fetchMedia(connection, mediaId);
    if (!file) {
      await finishMedia(workspaceId, mediaId, 'failed', { caError: 'media download failed' });
      return null;
    }

    const classification = await classify({ buffer: file.buffer, mimeType: file.mimeType, docTypes: allowedDocTypes(customDocTypes), customDocTypes, clientName: client.name, serviceType: client.serviceType });
    // A provider failure must not lose the file: vault it as unrecognised and
    // let staff re-check it.
    const result = classification || { docType: 'OTHER', confidence: 0, extractedId: '', holderName: '', isReadable: false, reason: 'classifier unavailable' };

    const executions = await CaOperationExecution.find({
      owner: workspaceId,
      client: client._id,
      status: { $in: ['ready', 'active', 'waiting', 'paused'] },
    }).select('operation documents').lean();
    const operations = executions.length
      ? await CaOperation.find({ _id: { $in: executions.map((row) => row.operation) }, owner: workspaceId }).select('goal').lean()
      : [];
    const expectedDocs = resolveExpectedDocs({ executions, operations, client });
    const decision = verifyInboundDoc({ classification: result, expectedDocs, client });
    decision.verification.model = CA_CLASSIFIER_MODEL;

    const engagements = await CaEngagement.find({ owner: client.owner, client: client._id, archivedAt: null }).sort({ createdAt: 1 }).lean();
    const target = pickEngagement(engagements, client, result.docType);

    let storage = null;
    let storageFailed = false;
    const fileInfo = whatsappFileInfo({ inbound, file, mediaId });
    if (fileInfo) {
      try {
        storage = await upload(file.buffer, fileInfo, { ownerId: client.owner, clientId: client._id });
      } catch (error) {
        storageFailed = true;
        console.error('[CA] inbound document storage failed:', error?.message || error);
      }
    } else {
      storageFailed = true;
    }
    const verification = applyVerification(decision, storageFailed);

    const duplicate = hasReceivedDoc(client.receivedDocs, result.docType);
    const existing = duplicate
      ? client.receivedDocs.find((doc) => upper(doc.docType) === upper(result.docType) && ['received', 'verified'].includes(String(doc.status || 'received')))
      : null;

    let entry = existing || null;
    if (!duplicate) {
      client.receivedDocs.push({
        docType: result.docType,
        mediaId: String(mediaId),
        filename: fileInfo?.originalname || String(inbound.filename || ''),
        extractedId: result.extractedId,
        status: decision.docStatus,
        source: 'whatsapp',
        engagementId: target?._id || null,
        financialYear: target?.financialYear || '',
        storage,
        verification,
        receivedAt: new Date(),
        ...(decision.docStatus === 'rejected' ? { rejectionReason: String(verification?.reason || '').trim().slice(0, 300) } : {}),
      });
      entry = client.receivedDocs.at(-1);
    } else if (existing && !existing.storage && storage) {
      // The earlier copy never reached storage; attach this one so the vault
      // becomes downloadable.
      existing.storage = storage;
      existing.filename = fileInfo?.originalname || existing.filename;
      existing.verification = verification;
    }

    const label = docLabel(result.docType, customDocTypes);
    if (!duplicate) {
      client.logs.push(buildLog(contact.name || client.name, 'document', `Received ${label} on WhatsApp (${verification.status.replaceAll('_', ' ')})`));
    }
    await client.save();

    const pending = resolvePendingDocs({ executions, operations, client });

    if (!duplicate && entry) {
      await publishOperationEvent({
        owner: client.owner,
        client: client._id,
        eventKey: `whatsapp-media:${mediaId}`,
        type: decision.docStatus === 'rejected' ? 'document.rejected' : 'document.received',
        source: 'client',
        payload: { resourceId: String(mediaId), docType: result.docType, status: decision.docStatus, engagementId: target?._id || null, reason: entry?.rejectionReason || '' },
      });
      await notifyCa({
        owner: client.owner,
        recipient: target?.assignedEmployeeId || client.assignedEmployeeId || null,
        actor: null,
        client: client._id,
        engagementId: target?._id || null,
        type: 'document.upload',
        message: notificationText({ client, decision, docType: result.docType, customDocTypes, pending }),
        link: `/dashboard/ca/clients/${client._id}`,
        dedupeKey: `wa-doc:${mediaId}`,
      });
    }

    const reply = buildDocReply({ clientName: client.name, customDocTypes, docType: result.docType, verification, pendingDocs: pending });
    const replyKey = `ca-doc:${mediaId}`;
    if (!(await WhatsAppMessage.exists({ workspaceId, idempotencyKey: replyKey }))) {
      await send({ connection, contact, conversation, text: reply, idempotencyKey: replyKey });
    }

    await finishMedia(workspaceId, mediaId, 'done', {
      caClientId: client._id,
      caDocId: entry?._id || null,
      caError: storageFailed ? 'file could not be stored' : '',
    });
    return { client, result, duplicate, storage, verification };
  } catch (error) {
    await finishMedia(workspaceId, mediaId, 'failed', { caError: String(error?.message || error).slice(0, 300) });
    throw error;
  }
};

export const logCaInboundText = async ({ connection, contact, message }) => {
  const text = String(message?.text?.body || message?.interactive?.button_reply?.title || '').trim();
  if (!text) return null;
  const client = await CaClient.findOne({ owner: connection.workspaceId, phone: contact.phone });
  if (!client) return null;
  client.logs.push(buildLog(contact.name || client.name, 'message', `WhatsApp: ${text}`));
  await client.save();
  const lower = text.toLowerCase();
  const intent = /\b(stop|unsubscribe|do not contact|don't contact)\b/.test(lower)
    ? 'stop'
    : /\b(dispute|wrong|not due)\b/.test(lower)
      ? 'dispute'
      : /\b(paid|payment sent|already paid)\b/.test(lower)
        ? 'payment_claim'
        : 'unclear';
  await publishOperationEvent({ owner: client.owner, client: client._id, eventKey: `whatsapp-text:${message?.id || message?.timestamp || Date.now()}`, type: 'client.message_received', source: 'client', payload: { intent, text: text.slice(0, 500) } });
  return client;
};

/**
 * Retries inbound media that never finished processing (provider outage,
 * restart, storage failure). The claim in handleCaInboundMedia is atomic, so
 * several API instances can run this safely.
 */
export const sweepInboundCaMedia = async ({ limit = 20, now = new Date() } = {}) => {
  const staleBefore = new Date(now.getTime() - STALE_PROCESSING_MS);
  const rows = await WhatsAppMedia.find({
    purpose: 'inbound',
    caAttempts: { $lt: MAX_ATTEMPTS },
    createdAt: { $gte: new Date(now.getTime() - SWEEP_WINDOW_MS) },
    $or: [
      { caStatus: 'pending' },
      { caStatus: 'failed' },
      { caStatus: 'processing', updatedAt: { $lte: staleBefore } },
    ],
  }).sort({ createdAt: 1 }).limit(limit).lean();

  let processed = 0;
  for (const row of rows) {
    if (row.caStatus === 'processing') {
      await WhatsAppMedia.updateOne({ _id: row._id }, { $set: { caStatus: 'failed' } });
    }
    const inboundMessage = await WhatsAppMessage.findOne({ workspaceId: row.workspaceId, mediaId: row.mediaId, direction: 'inbound' }).sort({ createdAt: -1 }).lean();
    if (!inboundMessage) {
      await WhatsAppMedia.updateOne({ _id: row._id }, { $set: { caStatus: 'skipped', caError: 'inbound message not found' } });
      continue;
    }
    const connection = await WhatsAppConnection.findOne({ workspaceId: row.workspaceId, phoneNumberId: row.phoneNumberId, status: 'connected' }).select('+accessToken').lean();
    if (!connection) {
      await WhatsAppMedia.updateOne({ _id: row._id }, { $set: { caStatus: 'failed', caError: 'WhatsApp connection unavailable' } });
      continue;
    }
    const conversation = await WhatsAppConversation.findById(inboundMessage.conversationId).lean();
    const contact = conversation ? await WhatsAppContact.findById(conversation.contactId).lean() : null;
    if (!conversation || !contact) {
      await WhatsAppMedia.updateOne({ _id: row._id }, { $set: { caStatus: 'skipped', caError: 'conversation not found' } });
      continue;
    }
    const message = { type: inboundMessage.type, [inboundMessage.type]: { id: row.mediaId, filename: row.filename || '', mime_type: row.mimeType } };
    try {
      await handleCaInboundMedia({ connection, contact, conversation, message });
      processed += 1;
    } catch (error) {
      console.error('[CA] inbound document retry failed:', error?.message || error);
    }
  }
  return { scanned: rows.length, processed };
};

export const startCaInboundMediaSweeper = (intervalMs = 10 * 60_000) => {
  const run = () => sweepInboundCaMedia()
    .then(({ scanned, processed }) => { if (scanned) console.log(`[CA] inbound document sweep: ${processed}/${scanned} processed`); })
    .catch((error) => console.error('[CA] inbound document sweep failed:', error?.message || error));
  const startup = setTimeout(run, 60_000);
  startup.unref?.();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return { stop: () => { clearTimeout(startup); clearInterval(timer); } };
};

export const sendInvoiceWhatsApp = async (client, invoice, pdfBuffer, passedSettings = null) => {
  try {
    const owner = invoice.owner;
    const phone = client?.phone;
    if (!phone) return { success: false, error: 'Client has no phone number for WhatsApp' };

    const connection = await WhatsAppConnection.findOne({ workspaceId: owner, status: 'connected' }).select('+accessToken').lean();
    if (!connection || !connection.phoneNumberId) {
      return { success: false, error: 'WhatsApp is not connected in settings.' };
    }

    const contact = await WhatsAppContact.findOneAndUpdate(
      { workspaceId: owner, phone },
      { $setOnInsert: { workspaceId: owner, phone, source: 'ca' }, ...(client.name ? { $set: { name: client.name } } : {}) },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    const conversation = await WhatsAppConversation.findOneAndUpdate(
      { workspaceId: owner, contactId: contact._id },
      { $setOnInsert: { workspaceId: owner, contactId: contact._id } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    const settings = passedSettings || await CaSettings.findOne({ owner }).lean();
    const qr = settings?.paymentQrCode || {};

    const amountRupees = (Number(invoice.totalPaise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 });
    const dueDateStr = invoice.dueAt ? new Date(invoice.dueAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'On Receipt';

    const upiDetails = qr.upiId ? `\n• *UPI ID:* ${qr.upiId}` : '';
    const bankDetails = (qr.accountNumber && qr.ifsc)
      ? `\n• *Bank:* ${qr.accountName || 'Firm'} | A/C: ${qr.accountNumber} | IFSC: ${qr.ifsc}`
      : '';

    const textMessage = `*Tax Invoice: ${invoice.invoiceNumber}*\n\nDear ${client.name || 'Client'},\n\nYour tax invoice for FY ${invoice.financialYear || ''} has been issued.\n\n• *Amount Due:* ₹${amountRupees}\n• *Due Date:* ${dueDateStr}${upiDetails}${bankDetails}${invoice.notes ? `\n• *Notes:* ${invoice.notes}` : ''}\n\n${qr.url ? 'Please scan the attached payment QR code or use the payment details above to complete payment. ' : 'Please use the payment details above to complete payment. '}Let us know once payment is initiated. Thank you!`;

    let sentMessage = null;
    const token = decryptSecret(connection.accessToken);

    if (pdfBuffer && pdfBuffer.length > 0) {
      try {
        const form = new FormData();
        const filename = `${String(invoice.invoiceNumber).replace(/[^a-zA-Z0-9-]/g, '-')}.pdf`;
        form.append('file', new Blob([pdfBuffer], { type: 'application/pdf' }), filename);
        form.append('messaging_product', 'whatsapp');
        form.append('type', 'application/pdf');

        const uploadRes = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/media`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: form,
          signal: AbortSignal.timeout(20000),
        });
        const uploadData = await uploadRes.json().catch(() => ({}));

        if (uploadRes.ok && uploadData?.id) {
          const mediaId = uploadData.id;
          const sendRes = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              recipient_type: 'individual',
              to: phone,
              type: 'document',
              document: { id: mediaId, caption: `Tax Invoice ${invoice.invoiceNumber} - ₹${amountRupees}`, filename },
            }),
            signal: AbortSignal.timeout(15000),
          });
          const sendData = await sendRes.json().catch(() => ({}));
          const providerMsgId = sendData?.messages?.[0]?.id;
          if (sendRes.ok && providerMsgId) {
            sentMessage = await WhatsAppMessage.create({
              workspaceId: owner,
              conversationId: conversation._id,
              direction: 'outbound',
              type: 'document',
              category: 'service',
              mediaId,
              mediaType: 'document',
              mediaCaption: `Tax Invoice ${invoice.invoiceNumber} - ₹${amountRupees}`,
              text: textMessage,
              status: 'accepted',
              providerMessageId: providerMsgId,
            });
            await WhatsAppConversation.updateOne({ _id: conversation._id }, { $set: { lastMessageAt: new Date(), lastMessagePreview: `Tax Invoice ${invoice.invoiceNumber}` } });
          }
        }
      } catch (mediaErr) {
        console.warn('[caWhatsApp] Media upload failed, falling back to text:', mediaErr?.message);
      }
    }

    // Include payment QR code if configured
    if (qr?.url) {
      try {
        let qrBuffer = null;
        let qrMime = 'image/png';
        if (qr.url.startsWith('data:')) {
          const match = qr.url.match(/^data:([^;]+);base64,(.*)$/);
          if (match) {
            qrMime = match[1] || 'image/png';
            qrBuffer = Buffer.from(match[2], 'base64');
          }
        } else if (qr.url.startsWith('http://') || qr.url.startsWith('https://')) {
          try {
            const fetchRes = await fetch(qr.url, { signal: AbortSignal.timeout(10000) });
            if (fetchRes.ok) {
              const arrayBuf = await fetchRes.arrayBuffer();
              qrBuffer = Buffer.from(arrayBuf);
              qrMime = fetchRes.headers.get('content-type') || 'image/png';
            }
          } catch (fetchErr) {
            console.warn('[caWhatsApp] Failed to fetch remote QR image:', fetchErr?.message);
          }
        }

        if (qrBuffer && qrBuffer.length > 0) {
          const qrForm = new FormData();
          const ext = qrMime.includes('jpeg') || qrMime.includes('jpg') ? 'jpg' : 'png';
          qrForm.append('file', new Blob([qrBuffer], { type: qrMime }), `payment-qr-${String(invoice.invoiceNumber).replace(/[^a-zA-Z0-9-]/g, '-')}.${ext}`);
          qrForm.append('messaging_product', 'whatsapp');
          qrForm.append('type', qrMime);

          const qrUploadRes = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/media`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: qrForm,
            signal: AbortSignal.timeout(20000),
          });
          const qrUploadData = await qrUploadRes.json().catch(() => ({}));

          if (qrUploadRes.ok && qrUploadData?.id) {
            const qrMediaId = qrUploadData.id;
            const qrCaption = `*Scan to Pay ₹${amountRupees} for Invoice ${invoice.invoiceNumber}*${qr.upiId ? `\n• UPI ID: ${qr.upiId}` : ''}\nScan with Google Pay, PhonePe, Paytm or any UPI app.`;

            const sendQrRes = await fetch(`https://graph.facebook.com/v24.0/${connection.phoneNumberId}/messages`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: phone,
                type: 'image',
                image: { id: qrMediaId, caption: qrCaption },
              }),
              signal: AbortSignal.timeout(15000),
            });
            const sendQrData = await sendQrRes.json().catch(() => ({}));
            const qrProviderMsgId = sendQrData?.messages?.[0]?.id;
            if (sendQrRes.ok && qrProviderMsgId) {
              const qrMsg = await WhatsAppMessage.create({
                workspaceId: owner,
                conversationId: conversation._id,
                direction: 'outbound',
                type: 'image',
                category: 'service',
                mediaId: qrMediaId,
                mediaType: 'image',
                mediaCaption: qrCaption,
                text: qrCaption,
                status: 'accepted',
                providerMessageId: qrProviderMsgId,
              });
              if (!sentMessage) sentMessage = qrMsg;
              await WhatsAppConversation.updateOne({ _id: conversation._id }, { $set: { lastMessageAt: new Date(), lastMessagePreview: `Payment QR ${invoice.invoiceNumber}` } });
            }
          }
        }
      } catch (qrErr) {
        console.warn('[caWhatsApp] QR code media upload/send failed:', qrErr?.message);
      }
    }

    if (!sentMessage) {
      sentMessage = await sendOutboundTextMessage({
        connection,
        contact,
        conversation,
        text: textMessage,
        idempotencyKey: `invoice:${invoice._id}:wa:${Date.now()}`,
      });
    }

    if (!sentMessage) {
      return { success: false, error: 'Could not send WhatsApp message. Verify WhatsApp connection.' };
    }

    return { success: true, message: sentMessage };
  } catch (error) {
    console.error('Error in sendInvoiceWhatsApp:', error);
    return { success: false, error: error.message || 'WhatsApp sending failed' };
  }
};

export const sendPaymentReminderWhatsApp = async (client, invoice, followupType = 'due_soon') => {
  try {
    const owner = invoice.owner;
    const phone = client?.phone;
    if (!phone) return { success: false, error: 'Client has no phone number' };

    const connection = await WhatsAppConnection.findOne({ workspaceId: owner, status: 'connected' }).select('+accessToken').lean();
    if (!connection || !connection.phoneNumberId) {
      return { success: false, error: 'WhatsApp is not connected.' };
    }

    const contact = await WhatsAppContact.findOneAndUpdate(
      { workspaceId: owner, phone },
      { $setOnInsert: { workspaceId: owner, phone, source: 'ca' }, ...(client.name ? { $set: { name: client.name } } : {}) },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    const conversation = await WhatsAppConversation.findOneAndUpdate(
      { workspaceId: owner, contactId: contact._id },
      { $setOnInsert: { workspaceId: owner, contactId: contact._id } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    const amountRupees = (Number(invoice.totalPaise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 });
    const text = followupType === 'overdue'
      ? `*Urgent Reminder: Overdue Invoice ${invoice.invoiceNumber}*\n\nDear ${client.name || 'Client'},\n\nYour invoice for ₹${amountRupees} is past due. Please settle the pending amount at your earliest convenience.\n\nThank you!`
      : `*Payment Reminder: Invoice ${invoice.invoiceNumber}*\n\nDear ${client.name || 'Client'},\n\nThis is a friendly reminder that invoice ${invoice.invoiceNumber} for ₹${amountRupees} is due on ${invoice.dueAt ? new Date(invoice.dueAt).toLocaleDateString('en-IN') : 'soon'}.\n\nThank you!`;

    const sent = await sendOutboundTextMessage({
      connection,
      contact,
      conversation,
      text,
      idempotencyKey: `reminder:${invoice._id}:${followupType}:${new Date().toISOString().slice(0, 10)}`,
    });

    return { success: Boolean(sent) };
  } catch (error) {
    return { success: false, error: error.message };
  }
};

export const sendPaymentConfirmationWhatsApp = async (client, invoice, receipt) => {
  try {
    const owner = invoice.owner;
    const phone = client?.phone;
    if (!phone) return { success: false };

    const connection = await WhatsAppConnection.findOne({ workspaceId: owner, status: 'connected' }).select('+accessToken').lean();
    if (!connection || !connection.phoneNumberId) return { success: false };

    const contact = await WhatsAppContact.findOneAndUpdate(
      { workspaceId: owner, phone },
      { $setOnInsert: { workspaceId: owner, phone, source: 'ca' }, ...(client.name ? { $set: { name: client.name } } : {}) },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    const conversation = await WhatsAppConversation.findOneAndUpdate(
      { workspaceId: owner, contactId: contact._id },
      { $setOnInsert: { workspaceId: owner, contactId: contact._id } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );

    const amountRupees = (Number(receipt?.amountPaise || invoice.totalPaise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 });
    const text = `*Payment Received: ${invoice.invoiceNumber}*\n\nDear ${client.name || 'Client'},\n\nWe have received your payment of ₹${amountRupees}. Receipt No: ${receipt?.receiptNumber || 'Confirmed'}.\n\nThank you for your business!`;

    const sent = await sendOutboundTextMessage({
      connection,
      contact,
      conversation,
      text,
      idempotencyKey: `payment-confirm:${invoice._id}:${Date.now()}`,
    });
    return { success: Boolean(sent) };
  } catch (error) {
    return { success: false, error: error.message };
  }
};
