import crypto from 'node:crypto';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import CaInvoiceReminder from '../models/CaInvoiceReminder.js';
import { sendWorkflowEmail } from '../config/sendEmail.js';

const DAY_MS = 86_400_000;
const BEFORE_DUE_DAYS = 3;
const OVERDUE_INTERVAL_DAYS = 7;

export const invoiceReminderSlot = (invoice, now = new Date()) => {
  if (!invoice?.dueAt || ['draft', 'paid', 'cancelled'].includes(invoice.status) || invoice.paidPaise >= invoice.totalPaise) return null;
  const dueAt = new Date(invoice.dueAt);
  if (!Number.isFinite(dueAt.getTime())) return null;
  if (dueAt > now && dueAt.getTime() - now.getTime() <= BEFORE_DUE_DAYS * DAY_MS) {
    return { kind: 'before_due', slot: dueAt.toISOString().slice(0, 10), dedupeKey: `invoice:${invoice._id}:before:${dueAt.toISOString().slice(0, 10)}` };
  }
  const overdueDays = Math.floor((now.getTime() - dueAt.getTime()) / DAY_MS);
  if (overdueDays >= 1) {
    const week = Math.floor((overdueDays - 1) / OVERDUE_INTERVAL_DAYS);
    return { kind: 'overdue', slot: week, dedupeKey: `invoice:${invoice._id}:overdue:${week}` };
  }
  return null;
};

export const invoiceReminderEmail = ({ invoice, client, kind, paymentUrl = '' }) => ({
  subject: kind === 'before_due' ? `Invoice ${invoice.invoiceNumber} is due soon` : `Invoice ${invoice.invoiceNumber} is overdue`,
  text: [
    `Hello ${client.name},`,
    kind === 'before_due' ? `Invoice ${invoice.invoiceNumber} is due on ${new Date(invoice.dueAt).toLocaleDateString('en-IN')}.` : `Invoice ${invoice.invoiceNumber} is overdue since ${new Date(invoice.dueAt).toLocaleDateString('en-IN')}.`,
    `Outstanding balance: INR ${(Math.max(0, invoice.totalPaise - invoice.paidPaise) / 100).toFixed(2)}.`,
    paymentUrl ? `Pay securely: ${paymentUrl}` : '',
    'Please contact the firm if you have already paid or need help.',
  ].filter(Boolean).join('\n\n'),
});

export const scanCaInvoicePaymentReminders = async ({ now = new Date(), limit = 500, queue } = {}) => {
  if (!queue) throw new Error('CA reminder queue is required');
  const horizon = new Date(now.getTime() + BEFORE_DUE_DAYS * DAY_MS);
  const rows = await CaInvoice.find({ status: { $in: ['sent', 'partially_paid', 'overdue'] }, $expr: { $lt: ['$paidPaise', '$totalPaise'] }, dueAt: { $lte: horizon } })
    .select('_id owner client invoiceNumber status dueAt totalPaise paidPaise').limit(limit).lean();
  let queued = 0;
  for (const invoice of rows) {
    const slot = invoiceReminderSlot(invoice, now);
    if (!slot) continue;
    const jobId = `ca-invoice-reminder:${crypto.createHash('sha1').update(slot.dedupeKey).digest('hex')}`;
    const job = await queue.add('invoice-payment-remind-send', { owner: String(invoice.owner), invoiceId: String(invoice._id), reminderKey: slot.dedupeKey }, {
      jobId, attempts: 3, backoff: { type: 'exponential', delay: 60_000 }, removeOnComplete: true, removeOnFail: true,
    });
    if (job && !job.finishedOn) queued += 1;
  }
  return { scanned: rows.length, queued };
};

export const sendCaInvoicePaymentReminder = async ({ owner, invoiceId, reminderKey, now = new Date(), sendEmail = sendWorkflowEmail }) => {
  const invoice = await CaInvoice.findOne({ _id: invoiceId, owner }).lean();
  if (!invoice) return { skipped: 'invoice-not-found' };
  if (['draft', 'paid', 'cancelled'].includes(invoice.status) || invoice.paidPaise >= invoice.totalPaise) return { skipped: 'invoice-paid-or-inactive' };
  const slot = invoiceReminderSlot(invoice, now);
  if (!slot || slot.dedupeKey !== reminderKey) return { skipped: 'not-due' };
  let claim;
  try {
    claim = await CaInvoiceReminder.findOneAndUpdate({ dedupeKey: reminderKey, $or: [
      { status: { $in: ['failed', 'sending'] }, updatedAt: { $lt: new Date(now.getTime() - 5 * 60_000) } },
    ] }, { $set: { owner, invoice: invoice._id, client: invoice.client, kind: slot.kind, status: 'sending', error: '' }, $inc: { attemptCount: 1 } }, { new: true });
    if (!claim) claim = await CaInvoiceReminder.create({ owner, invoice: invoice._id, client: invoice.client, dedupeKey: reminderKey, kind: slot.kind, status: 'sending', attemptCount: 1 });
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await CaInvoiceReminder.findOne({ dedupeKey: reminderKey }).lean();
    if (existing?.status === 'sent' || existing?.status === 'skipped') return { skipped: 'duplicate' };
    claim = await CaInvoiceReminder.findOneAndUpdate({ dedupeKey: reminderKey, status: 'failed' }, { $set: { status: 'sending', error: '' }, $inc: { attemptCount: 1 } }, { new: true });
    if (!claim) return { skipped: 'already-sending' };
  }
  const client = await CaClient.findOne({ _id: invoice.client, owner }).select('name email').lean();
  if (!client?.email) {
    await CaInvoiceReminder.updateOne({ _id: claim._id }, { $set: { status: 'skipped', error: 'Client email is missing' } });
    return { skipped: 'no-client-email' };
  }
  // Recheck the invoice after the claim so a payment racing this worker stops the reminder.
  const current = await CaInvoice.findOne({ _id: invoice._id, owner }).select('status totalPaise paidPaise').lean();
  if (!current || ['paid', 'cancelled', 'draft'].includes(current.status) || current.paidPaise >= current.totalPaise) {
    await CaInvoiceReminder.updateOne({ _id: claim._id }, { $set: { status: 'skipped', error: 'Invoice is no longer payable' } });
    return { skipped: 'invoice-paid-or-inactive' };
  }
  const latestLink = await CaInvoicePayment.findOne({ owner, invoice: invoice._id, mode: 'payment_link', status: 'created', resourceUrl: { $ne: '' } }).sort({ createdAt: -1 }).select('resourceUrl').lean();
  try {
    const delivery = await sendEmail({ to: client.email, ...invoiceReminderEmail({ invoice: { ...invoice, ...current }, client, kind: slot.kind, paymentUrl: latestLink?.resourceUrl || '' }) });
    if (!delivery?.sent) throw new Error(delivery?.skipped || 'Email delivery failed');
    await CaInvoiceReminder.updateOne({ _id: claim._id }, { $set: { status: 'sent', email: client.email, sentAt: now, error: '' } });
    return { sent: true, kind: slot.kind };
  } catch (error) {
    await CaInvoiceReminder.updateOne({ _id: claim._id }, { $set: { status: 'failed', email: client.email, error: String(error?.message || error).slice(0, 300) } });
    throw error;
  }
};
