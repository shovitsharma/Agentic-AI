import { caWebhookQueue } from '../config/queue.js';
import { deliverCaWebhook } from '../services/caWebhooks.js';
import { logger } from '../utils/logger.js';
import CaWebhookDelivery from '../models/CaWebhookDelivery.js';

caWebhookQueue.process('deliver', 5, async (job) => deliverCaWebhook(job.data.deliveryId));
void CaWebhookDelivery.find({ status: 'pending' }).select('_id').lean().then((rows) => Promise.all(rows.map((row) => caWebhookQueue.add('deliver', { deliveryId: String(row._id) }, { jobId: `ca-webhook:${row._id}` })))).catch((error) => {
  logger.error('ca_webhook_recovery_enqueue_failed', { error: error?.message || String(error) });
});
caWebhookQueue.on('failed', (job, error) => {
  logger.error('ca_webhook_delivery_failed', { jobId: job?.id || null, deliveryId: job?.data?.deliveryId || null, attempts: job?.attemptsMade || 0, error: error?.message || String(error) });
  if (job?.data?.deliveryId && job.attemptsMade >= (job.opts?.attempts || 5)) {
    void CaWebhookDelivery.updateOne({ _id: job.data.deliveryId, status: { $ne: 'delivered' } }, { $set: { status: 'failed' } }).catch(() => {});
  }
});

export default caWebhookQueue;
