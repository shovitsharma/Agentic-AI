import axios from 'axios';
import crypto from 'node:crypto';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';

const api = 'https://api.razorpay.com/v1';

export const createCaInvoicePayment = async ({ owner, invoiceId, mode, amountPaise, requestKey, http = axios, env = process.env }) => {
  if (!['order', 'payment_link', 'upi_qr'].includes(mode)) throw new ErrorHandler(400, 'Choose a supported payment option');
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new ErrorHandler(503, 'Razorpay payments are not configured on this server');
  const invoice = await CaInvoice.findOne({ _id: invoiceId, owner }).populate('client', 'name phone email');
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  if (['draft', 'cancelled', 'paid'].includes(invoice.status)) throw new ErrorHandler(409, 'This invoice is not payable');
  const outstanding = invoice.totalPaise - invoice.paidPaise;
  const amount = amountPaise === undefined ? outstanding : Number(amountPaise);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > outstanding) throw new ErrorHandler(400, 'Payment amount must be a whole number of paise within the outstanding balance');
  const key = String(requestKey || '').trim().slice(0, 100);
  if (key) {
    const existing = await CaInvoicePayment.findOne({ owner, requestKey: key });
    if (existing) {
      if (String(existing.invoice) !== String(invoice._id) || existing.mode !== mode || existing.amountPaise !== amount) throw new ErrorHandler(409, 'Payment request key was already used for another payment');
      return { payment: existing, reused: true };
    }
  }
  const localId = crypto.randomUUID();
  let payment;
  try {
    payment = await CaInvoicePayment.create({ owner, invoice: invoice._id, mode, requestKey: key, providerOrderId: `local_${localId}`, amountPaise: amount });
  } catch (error) {
    if (error?.code !== 11000 || !key) throw error;
    const existing = await CaInvoicePayment.findOne({ owner, requestKey: key });
    if (existing && String(existing.invoice) === String(invoice._id) && existing.mode === mode && existing.amountPaise === amount) return { payment: existing, reused: true };
    throw new ErrorHandler(409, 'Payment request key was already used for another payment');
  }
  const receipt = `ca_${payment._id.toString().slice(-28)}`;
  const auth = { username: env.RAZORPAY_KEY_ID, password: env.RAZORPAY_KEY_SECRET };
  const client = invoice.client || await CaClient.findOne({ _id: invoice.client, owner }).lean();
  try {
    let response;
    if (mode === 'order') {
      response = await http.post(`${api}/orders`, { amount, currency: 'INR', receipt, notes: { ca_invoice_id: String(invoice._id), ca_workspace_id: String(owner) } }, { auth, timeout: 15000 });
      payment.providerOrderId = response.data.id;
    } else if (mode === 'payment_link') {
      response = await http.post(`${api}/payment_links`, { amount, currency: 'INR', accept_partial: false, reference_id: receipt, description: `Invoice ${invoice.invoiceNumber}`, customer: { name: client?.name || '', contact: client?.phone || '', email: client?.email || '' }, notify: { sms: false, email: false }, reminder_enable: false, notes: { ca_invoice_id: String(invoice._id), ca_workspace_id: String(owner) } }, { auth, timeout: 15000 });
      payment.providerLinkId = response.data.id;
      payment.resourceUrl = response.data.short_url || '';
      if (response.data.order_id) payment.providerOrderId = response.data.order_id;
    } else {
      response = await http.post(`${api}/payments/qr_codes`, { type: 'upi_qr', name: `Invoice ${invoice.invoiceNumber}`.slice(0, 40), usage: 'single_use', fixed_amount: true, payment_amount: amount, description: `Invoice ${invoice.invoiceNumber}`.slice(0, 80), notes: { ca_invoice_id: String(invoice._id), ca_workspace_id: String(owner) } }, { auth, timeout: 15000 });
      payment.providerQrCodeId = response.data.id;
      payment.resourceUrl = response.data.image_url || response.data.qr_code_url || '';
      if (response.data.payment?.order_id) payment.providerOrderId = response.data.payment.order_id;
    }
    payment.providerResponse = { id: response.data.id, status: response.data.status || '', shortUrl: response.data.short_url || '', imageUrl: response.data.image_url || '', orderId: response.data.order_id || '' };
    await payment.save();
  } catch (error) {
    payment.status = 'failed';
    payment.failureReason = `Razorpay resource creation failed${error?.response?.status ? ` (provider ${error.response.status})` : ''}`;
    await payment.save();
    if (error instanceof ErrorHandler) throw error;
    throw new ErrorHandler(502, 'Razorpay could not create the payment option. Try again.');
  }
  return { payment, reused: false, keyId: env.RAZORPAY_KEY_ID };
};

export const listCaInvoicePayments = async ({ owner, invoiceId }) => {
  const invoice = await CaInvoice.exists({ _id: invoiceId, owner });
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  return CaInvoicePayment.find({ owner, invoice: invoiceId }).sort({ createdAt: -1 }).lean();
};
