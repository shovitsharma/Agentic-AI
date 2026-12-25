import crypto from 'node:crypto';
import mongoose from 'mongoose';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import CaInvoicePaymentEvent from '../models/CaInvoicePaymentEvent.js';
import CaReceipt from '../models/CaReceipt.js';
import { createCaReceipt } from './caReceipts.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { publishOperationEvent } from './caOperationEngine.js';

export const verifyRazorpayWebhookSignature = (rawBody, signature, secret) => {
  if (!rawBody || !signature || !secret) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const received = Buffer.from(String(signature));
  return received.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), received);
};

const rupeesToPaise = (value) => Number.isSafeInteger(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
export const calculateCaInvoiceBalance = ({ totalPaise, paidPaise, capturedPaise = 0, refundedPaise = 0, dueAt = null, now = new Date() }) => {
  const total = Math.max(0, Number(totalPaise) || 0);
  const paid = Math.max(0, Number(paidPaise) || 0);
  const captured = Math.max(0, Number(capturedPaise) || 0);
  const refunded = Math.max(0, Number(refundedPaise) || 0);
  const nextPaidPaise = Math.min(total, Math.max(0, paid + captured - refunded));
  const status = nextPaidPaise >= total ? 'paid' : nextPaidPaise > 0 ? 'partially_paid' : dueAt && new Date(dueAt) < now ? 'overdue' : 'sent';
  return { paidPaise: nextPaidPaise, outstandingPaise: total - nextPaidPaise, status };
};

export const reconcileCaPaymentWebhook = async ({ body = {}, eventId, rawBody, signature, secret = process.env.RAZORPAY_WEBHOOK_SECRET }) => {
  if (!verifyRazorpayWebhookSignature(rawBody, signature, secret)) throw new ErrorHandler(401, 'Webhook signature is invalid');
  const stableEventId = String(eventId || crypto.createHash('sha256').update(rawBody).digest('hex')).slice(0, 200);
  const eventName = String(body.event || '');
  const paymentEntity = body.payload?.payment?.entity || {};
  const linkEntity = body.payload?.payment_link?.entity || {};
  const paymentId = String(paymentEntity.id || '');
  const providerOrderId = String(paymentEntity.order_id || linkEntity.order_id || '');
  const providerLinkId = String(paymentEntity.payment_link_id || linkEntity.id || '');
  const providerQrCodeId = String(paymentEntity.qr_code_id || body.payload?.qr_code?.entity?.id || '');
  const supported = ['payment.captured', 'payment.failed', 'payment_link.paid', 'payment.refunded'];
  if (!supported.includes(eventName)) return { ignored: true, reason: 'unsupported-event' };
  const selector = [providerOrderId && { providerOrderId }, providerLinkId && { providerLinkId }, providerQrCodeId && { providerQrCodeId }, paymentId && { $or: [{ providerPaymentId: paymentId }, { providerPaymentIds: paymentId }] }].filter(Boolean);
  if (!selector.length) return { ignored: true, reason: 'missing-payment-reference' };

  const session = await mongoose.startSession();
  let outcome;
  try {
    await session.withTransaction(async () => {
      const event = await CaInvoicePaymentEvent.create([{
        providerEventId: stableEventId,
        event: eventName,
        providerPaymentId: paymentId,
        status: 'processing',
      }], { session }).then((rows) => rows[0]);
      const attempt = await CaInvoicePayment.findOne({ $or: selector }).session(session);
      if (!attempt) throw new ErrorHandler(404, 'Payment attempt was not found');
      const invoice = await CaInvoice.findOne({ _id: attempt.invoice, owner: attempt.owner }).session(session);
      if (!invoice) throw new ErrorHandler(404, 'Invoice for payment was not found');
      event.invoice = invoice._id;
      event.payment = attempt._id;

      if (eventName === 'payment.captured' || eventName === 'payment_link.paid') {
        if (paymentId && attempt.providerPaymentIds.includes(paymentId)) {
          event.status = 'ignored';
          event.note = 'Payment was already recorded';
        } else {
          const amount = rupeesToPaise(eventName === 'payment_link.paid' ? (linkEntity.amount_paid ?? paymentEntity.amount) : paymentEntity.amount);
          if (!amount) throw new ErrorHandler(400, 'Captured payment amount is invalid');
          const remaining = Math.max(0, invoice.totalPaise - invoice.paidPaise);
          if (amount > remaining) {
            event.status = 'ignored';
            event.amountPaise = amount;
            event.note = 'Captured amount exceeds invoice balance';
          } else {
            const balance = calculateCaInvoiceBalance({ totalPaise: invoice.totalPaise, paidPaise: invoice.paidPaise, capturedPaise: amount, dueAt: invoice.dueAt });
            invoice.paidPaise = balance.paidPaise;
            invoice.status = balance.status;
            await invoice.save({ session });
            attempt.paidPaise += amount;
            attempt.status = attempt.paidPaise >= attempt.amountPaise ? 'paid' : 'partially_paid';
            if (paymentId) {
              attempt.providerPaymentId ||= paymentId;
              attempt.providerPaymentIds.addToSet(paymentId);
            }
            await attempt.save({ session });
            const createdAt = Number(paymentEntity.created_at);
            const paidAt = createdAt > 0 ? new Date(createdAt * 1000) : new Date();
            await createCaReceipt({ payment: attempt, invoice, paymentId: paymentId || stableEventId, amountPaise: amount, paidAt, session });
            event.amountPaise = amount;
            event.status = 'processed';
          }
        }
      } else if (eventName === 'payment.failed') {
        if (attempt.status === 'created') attempt.status = 'failed';
        attempt.failureReason = String(paymentEntity.error_description || paymentEntity.error_code || 'Payment failed at provider').slice(0, 240);
        if (paymentId) attempt.providerPaymentIds.addToSet(paymentId);
        await attempt.save({ session });
        event.status = 'processed';
        event.note = attempt.failureReason;
      } else {
        const receipt = paymentId ? await CaReceipt.findOne({ providerPaymentId: paymentId }).session(session) : null;
        const hasCumulativeRefund = Number.isSafeInteger(Number(paymentEntity.amount_refunded)) && Number(paymentEntity.amount_refunded) >= 0;
        const refundAmount = rupeesToPaise(hasCumulativeRefund ? paymentEntity.amount_refunded : (paymentEntity.refund_amount || body.payload?.refund?.entity?.amount));
        const alreadyRefunded = receipt?.refundedPaise ?? attempt.refundedPaise;
        const refundable = receipt ? Math.max(0, receipt.amountPaise - receipt.refundedPaise) : Math.max(0, attempt.paidPaise - attempt.refundedPaise);
        const amount = Math.min(hasCumulativeRefund ? Math.max(0, refundAmount - alreadyRefunded) : refundAmount, refundable);
        if (amount) {
          attempt.refundedPaise += amount;
          attempt.status = attempt.refundedPaise >= attempt.paidPaise ? 'refunded' : 'partially_refunded';
          const balance = calculateCaInvoiceBalance({ totalPaise: invoice.totalPaise, paidPaise: invoice.paidPaise, refundedPaise: amount, dueAt: invoice.dueAt });
          invoice.paidPaise = balance.paidPaise;
          invoice.status = balance.status;
          const saves = [attempt.save({ session }), invoice.save({ session })];
          if (receipt) {
            receipt.refundedPaise += amount;
            receipt.status = receipt.refundedPaise >= receipt.amountPaise ? 'refunded' : 'partially_refunded';
            receipt.refundedAt = new Date();
            saves.push(receipt.save({ session }));
          }
          await Promise.all(saves);
          event.amountPaise = amount;
          event.status = 'processed';
        } else {
          event.status = 'ignored';
          event.note = 'No captured balance remains to refund';
        }
      }
      event.processedAt = new Date();
      await event.save({ session });
      outcome = { processed: event.status === 'processed', ignored: event.status === 'ignored', owner: invoice.owner, clientId: invoice.client, invoiceId: invoice._id, paidPaise: invoice.paidPaise, invoiceStatus: invoice.status };
    });
  } catch (error) {
    if (error?.code === 11000) return { duplicate: true };
    throw error;
  } finally {
    await session.endSession();
  }
  if (outcome?.invoiceId) {
    await publishOperationEvent({
      owner: outcome.owner || null,
      client: outcome.clientId || null,
      eventKey: `invoice-payment:${stableEventId}`,
      type: 'invoice.payment_recorded',
      source: 'provider',
      payload: { invoiceId: String(outcome.invoiceId), invoiceStatus: outcome.invoiceStatus, paidPaise: outcome.paidPaise, providerEventId: stableEventId },
    });
  }
  return outcome;
};
