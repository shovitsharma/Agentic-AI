import crypto from 'node:crypto';
import { reconcileCaPaymentWebhook } from '../services/caPaymentReconciliation.js';

export const caPaymentWebhook = async (req, res) => {
  const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  const result = await reconcileCaPaymentWebhook({
    body: req.body,
    rawBody,
    signature: req.get('x-razorpay-signature'),
    eventId: req.get('x-razorpay-event-id') || crypto.createHash('sha256').update(rawBody).digest('hex'),
  });
  res.json({ success: true, ...result });
};
