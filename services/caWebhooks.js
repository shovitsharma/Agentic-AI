import crypto from 'node:crypto';
import CaWebhookEndpoint, { CA_WEBHOOK_EVENTS } from '../models/CaWebhookEndpoint.js';
import CaWebhookDelivery from '../models/CaWebhookDelivery.js';
import { caWebhookQueue } from '../config/queue.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import { logger } from '../utils/logger.js';
import { postSignedCaWebhook, validateCaWebhookUrl } from './caWebhookSecurity.js';

export const dispatchCaWebhookEvent = async ({ owner, event, resource, resourceId, clientId = null, branchId = null }) => {
  if (!CA_WEBHOOK_EVENTS.includes(event)) return;
  try {
    const endpoints = await CaWebhookEndpoint.find({ owner, active: true, events: event }).select('_id').lean();
    const occurredAt = new Date().toISOString();
    for (const endpoint of endpoints) {
      try {
      const eventId = crypto.randomUUID();
      const payload = { id: eventId, event, occurredAt, data: { resource, id: String(resourceId), ...(clientId ? { clientId: String(clientId) } : {}), branchId: branchId ? String(branchId) : null } };
      const delivery = await CaWebhookDelivery.create({ owner, endpoint: endpoint._id, eventId, event, payload });
      await caWebhookQueue.add('deliver', { deliveryId: String(delivery._id) }, { jobId: `ca-webhook:${delivery._id}` });
      } catch (error) {
        logger.error('ca_webhook_enqueue_failed', { event, endpointId: String(endpoint._id), error: error?.message || String(error) });
      }
    }
  } catch (error) {
    logger.error('ca_webhook_enqueue_failed', { event, error: error?.message || String(error) });
  }
};

export const deliverCaWebhook = async (deliveryId) => {
  const delivery = await CaWebhookDelivery.findById(deliveryId);
  if (!delivery || delivery.status === 'delivered') return { skipped: true };
  const endpoint = await CaWebhookEndpoint.findOne({ _id: delivery.endpoint, owner: delivery.owner, active: true });
  if (!endpoint) {
    await CaWebhookDelivery.updateOne({ _id: delivery._id }, { $set: { status: 'failed', lastError: 'Webhook endpoint is inactive' } });
    return { skipped: true };
  }
  await CaWebhookDelivery.updateOne({ _id: delivery._id }, { $inc: { attempts: 1 }, $set: { status: 'pending', lastError: '' } });
  try {
    const response = await postSignedCaWebhook({
      url: endpoint.url, secret: decryptSecret(endpoint.secretEncrypted), event: delivery.event,
      eventId: delivery.eventId, payload: delivery.payload,
    });
    await CaWebhookDelivery.updateOne({ _id: delivery._id }, { $set: { responseStatus: response.status } });
    if (!response.ok) throw new Error(`Webhook receiver returned HTTP ${response.status}`);
    const deliveredAt = new Date();
    await Promise.all([
      CaWebhookDelivery.updateOne({ _id: delivery._id }, { $set: { status: 'delivered', deliveredAt, lastError: '' } }),
      CaWebhookEndpoint.updateOne({ _id: endpoint._id }, { $set: { lastDeliveredAt: deliveredAt } }),
    ]);
    return { delivered: true, status: response.status };
  } catch (error) {
    await CaWebhookDelivery.updateOne({ _id: delivery._id }, { $set: { lastError: String(error?.message || error).slice(0, 500) } });
    throw error;
  }
};

export { validateCaWebhookUrl };
