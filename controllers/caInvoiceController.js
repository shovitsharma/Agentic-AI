import mongoose from 'mongoose';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaSettings from '../models/CaSettings.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { sendCaInvoiceEmail } from '../config/sendEmail.js';
import { buildCaInvoicePdf } from '../services/caInvoicePdf.js';
import { createCaInvoice, normalizeInvoiceInput } from '../services/caInvoices.js';
import { createCaReceipt } from '../services/caReceipts.js';
import { sendInvoiceWhatsApp, sendPaymentConfirmationWhatsApp } from '../services/caWhatsApp.js';
import { dispatchCaWebhookEvent } from '../services/caWebhooks.js';
import { publishOperationEvent } from '../services/caOperationEngine.js';

const STATUSES = ['draft', 'sent', 'partially_paid', 'paid', 'overdue', 'cancelled'];

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

export const listInvoices = async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter = { owner: req.caOwner };
  if (req.caScopedClientIds) filter.client = { $in: req.caScopedClientIds };
  if (req.query.client) {
    const clientId = validId(req.query.client);
    if (req.caScopedClientIds && !req.caScopedClientIds.some((id) => String(id) === String(clientId))) throw new ErrorHandler(404, 'Client not found');
    filter.client = clientId;
  }
  if (req.query.status) {
    const statuses = String(req.query.status).split(',').map((value) => value.trim());
    if (statuses.some((status) => !STATUSES.includes(status))) throw new ErrorHandler(400, 'Invalid invoice status');
    filter.status = { $in: statuses };
  }
  const [invoices, total] = await Promise.all([
    CaInvoice.find(filter).populate('client', 'name phone email').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CaInvoice.countDocuments(filter),
  ]);
  res.json({ success: true, data: { invoices, total, page, pages: Math.ceil(total / limit) } });
};

export const getInvoice = async (req, res) => {
  const invoiceFilter = { _id: validId(req.params.id), owner: req.caOwner };
  if (req.caScopedClientIds) invoiceFilter.client = { $in: req.caScopedClientIds };
  const invoice = await CaInvoice.findOne(invoiceFilter)
    .populate('client', 'name phone email')
    .populate('engagementId', 'service financialYear')
    .lean();
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  res.json({ success: true, data: invoice });
};

export const createInvoice = async (req, res) => {
  const clientId = validId(req.body?.client);
  if (req.caScopedClientIds && !req.caScopedClientIds.some((id) => String(id) === String(clientId))) throw new ErrorHandler(404, 'Client not found');
  if (req.caCustomRole && req.caCustomRole.approvalLimitPaise !== null) {
    const normalized = normalizeInvoiceInput(req.body || {});
    if (!normalized.ok) throw new ErrorHandler(400, normalized.error);
    if (normalized.invoice.totalPaise > req.caCustomRole.approvalLimitPaise) throw new ErrorHandler(403, `This role can create invoices up to ₹${(req.caCustomRole.approvalLimitPaise / 100).toFixed(2)}`);
  }
  const engagementId = req.body?.engagementId ? validId(req.body.engagementId) : null;
  const client = await CaClient.findOne({ _id: clientId, owner: req.caOwner }).select('branchId');
  if (!client) throw new ErrorHandler(404, 'Client not found');
  const result = await createCaInvoice({ owner: req.caOwner, clientId, engagementId, input: req.body, createdBy: req.user?._id || null });
  if (!result.ok) throw new ErrorHandler(result.error === 'Client not found' || result.error.startsWith('Engagement') ? 404 : 400, result.error);
  await auditCa(req, 'invoice.create', 'invoice', result.invoice._id, { invoiceNumber: result.invoice.invoiceNumber, clientId });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'invoice.created', resource: 'invoice', resourceId: result.invoice._id, branchId: client.branchId });
  const invoice = await CaInvoice.findOne({ _id: result.invoice._id, owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) }).populate('client', 'name phone email').lean();
  res.status(201).json({ success: true, data: invoice });
};

export const updateInvoice = async (req, res) => {
  const invoiceFilter = { _id: validId(req.params.id), owner: req.caOwner };
  if (req.caScopedClientIds) invoiceFilter.client = { $in: req.caScopedClientIds };
  const invoice = await CaInvoice.findOne(invoiceFilter);
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  if (invoice.status !== 'draft') throw new ErrorHandler(409, 'Only draft invoices can be edited');
  if (invoice.deliveryStatus === 'sending') throw new ErrorHandler(409, 'Invoice email is currently being sent');
  if (req.body?.engagementId !== undefined) {
    const engagementId = req.body.engagementId ? validId(req.body.engagementId) : null;
    if (engagementId && !await CaEngagement.exists({ _id: engagementId, owner: req.caOwner, client: invoice.client, archivedAt: null })) {
      throw new ErrorHandler(404, 'Engagement not found for this client');
    }
    invoice.engagementId = engagementId;
  }
  if (req.body?.items !== undefined) {
    const normalized = normalizeInvoiceInput({ ...invoice.toObject(), ...req.body });
    if (!normalized.ok) throw new ErrorHandler(400, normalized.error);
    if (req.caCustomRole && req.caCustomRole.approvalLimitPaise !== null && normalized.invoice.totalPaise > req.caCustomRole.approvalLimitPaise) throw new ErrorHandler(403, 'This invoice is above your role approval limit');
    Object.assign(invoice, normalized.invoice);
  } else {
    if (req.body?.dueAt !== undefined) {
      const dueAt = req.body.dueAt ? new Date(req.body.dueAt) : null;
      if (dueAt && !Number.isFinite(dueAt.getTime())) throw new ErrorHandler(400, 'Due date is invalid');
      invoice.dueAt = dueAt;
    }
    if (req.body?.notes !== undefined) invoice.notes = String(req.body.notes || '').trim().slice(0, 3000);
  }
  await invoice.save();
  await auditCa(req, 'invoice.update', 'invoice', invoice._id, { invoiceNumber: invoice.invoiceNumber });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'invoice.updated', resource: 'invoice', resourceId: invoice._id, clientId: invoice.client, branchId: invoice.branchId });
  await publishOperationEvent({ owner: req.caOwner, client: invoice.client, eventKey: `invoice:${invoice._id}:updated:${invoice.updatedAt?.getTime?.() || Date.now()}`, type: 'invoice.updated', source: 'staff', payload: { resourceId: String(invoice._id), invoiceId: String(invoice._id), invoiceStatus: invoice.status, paidPaise: invoice.paidPaise } });
  res.json({ success: true, data: invoice });
};

export const downloadInvoicePdf = async (req, res) => {
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) })
    .populate('client', 'name phone email')
    .lean();
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  const settings = await CaSettings.findOne({ owner: req.caOwner }).lean();
  const pdf = buildCaInvoicePdf({
    ...invoice,
    status: invoice.status === 'draft' ? (req.query.final === 'true' ? 'sent' : invoice.status) : invoice.status,
    isFinal: invoice.status !== 'draft' || req.query.final === 'true',
  }, null, { bankDetails: settings?.paymentQrCode });
  const filename = `${invoice.invoiceNumber.replace(/[^a-zA-Z0-9-]/g, '-')}.pdf`;
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Length', pdf.length);
  res.send(pdf);
};

export const sendInvoice = async (req, res) => {
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) }).populate('client', 'name phone email');
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  if (invoice.status !== 'draft') throw new ErrorHandler(409, 'Only draft invoices can be sent');

  if (!invoice.client?.phone) {
    throw new ErrorHandler(400, 'Add a WhatsApp phone number to the client before sending this invoice');
  }

  const claim = await CaInvoice.updateOne(
    { _id: invoice._id, owner: req.caOwner, status: 'draft', deliveryStatus: { $ne: 'sending' } },
    { $set: { deliveryStatus: 'sending' } },
  );
  if (!claim.modifiedCount) throw new ErrorHandler(409, 'Invoice is already being sent or the invoice changed');

  const settings = await CaSettings.findOne({ owner: req.caOwner }).lean();

  // Generate PDF explicitly marked as issued/sent so it NEVER prints DRAFT
  const pdfBuffer = buildCaInvoicePdf({ ...invoice.toObject(), status: 'sent', isFinal: true }, null, { bankDetails: settings?.paymentQrCode });

  let waResult;
  try {
    waResult = await sendInvoiceWhatsApp(invoice.client, invoice, pdfBuffer, settings);
  } catch (err) {
    await CaInvoice.updateOne({ _id: invoice._id, owner: req.caOwner, deliveryStatus: 'sending' }, { $set: { deliveryStatus: 'failed' } });
    throw new ErrorHandler(503, err.message || 'WhatsApp sending failed');
  }

  if (!waResult.success) {
    await CaInvoice.updateOne({ _id: invoice._id, owner: req.caOwner, deliveryStatus: 'sending' }, { $set: { deliveryStatus: 'failed' } });
    throw new ErrorHandler(503, waResult.error || 'WhatsApp message failed to deliver');
  }

  invoice.status = 'sent';
  invoice.deliveryStatus = 'sent';
  invoice.issuedAt = invoice.issuedAt || new Date();
  invoice.sentAt = new Date();
  await invoice.save();

  await auditCa(req, 'invoice.send', 'invoice', invoice._id, { invoiceNumber: invoice.invoiceNumber, channel: 'whatsapp', phone: invoice.client.phone });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'invoice.sent', resource: 'invoice', resourceId: invoice._id, clientId: invoice.client?._id || invoice.client, branchId: invoice.branchId });
  await publishOperationEvent({ owner: req.caOwner, client: invoice.client?._id || invoice.client, eventKey: `invoice:${invoice._id}:sent:${invoice.sentAt?.getTime?.() || Date.now()}`, type: 'invoice.sent', source: 'staff', payload: { resourceId: String(invoice._id), invoiceId: String(invoice._id), invoiceStatus: invoice.status, paidPaise: invoice.paidPaise } });

  res.json({ success: true, data: invoice, whatsappSent: true });
};

export const markInvoiceSent = async (req, res) => {
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) }).populate('client', 'name phone email');
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  if (invoice.status !== 'draft') throw new ErrorHandler(409, 'Only draft invoices can be marked as sent');

  invoice.status = 'sent';
  invoice.deliveryStatus = 'sent';
  invoice.issuedAt = invoice.issuedAt || new Date();
  invoice.sentAt = new Date();
  await invoice.save();

  await auditCa(req, 'invoice.mark_sent', 'invoice', invoice._id, { invoiceNumber: invoice.invoiceNumber });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'invoice.sent', resource: 'invoice', resourceId: invoice._id, clientId: invoice.client?._id || invoice.client, branchId: invoice.branchId });
  await publishOperationEvent({ owner: req.caOwner, client: invoice.client?._id || invoice.client, eventKey: `invoice:${invoice._id}:sent:${invoice.sentAt?.getTime?.() || Date.now()}`, type: 'invoice.sent', source: 'staff', payload: { resourceId: String(invoice._id), invoiceId: String(invoice._id), invoiceStatus: invoice.status, paidPaise: invoice.paidPaise } });

  res.json({ success: true, data: invoice });
};

export const markInvoicePaid = async (req, res) => {
  const invoice = await CaInvoice.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) }).populate('client', 'name phone email');
  if (!invoice) throw new ErrorHandler(404, 'Invoice not found');
  if (invoice.status === 'paid') throw new ErrorHandler(400, 'Invoice is already marked as paid');
  if (invoice.status === 'cancelled') throw new ErrorHandler(400, 'Cannot record payment for a cancelled invoice');

  const paymentMode = String(req.body?.mode || 'bank_transfer').toLowerCase();
  const paymentRef = String(req.body?.reference || `manual-${Date.now()}`).trim();
  const paidAt = req.body?.paidAt ? new Date(req.body.paidAt) : new Date();
  const remainingPaise = Math.max(0, invoice.totalPaise - invoice.paidPaise);

  if (remainingPaise <= 0) {
    invoice.status = 'paid';
    await invoice.save();
    return res.json({ success: true, data: invoice });
  }

  const payment = await CaInvoicePayment.create({
    owner: req.caOwner,
    invoice: invoice._id,
    provider: 'manual',
    mode: ['bank_transfer', 'cash', 'upi', 'cheque', 'order', 'payment_link', 'upi_qr'].includes(paymentMode) ? paymentMode : 'bank_transfer',
    providerPaymentId: paymentRef,
    providerPaymentIds: [paymentRef],
    amountPaise: remainingPaise,
    paidPaise: remainingPaise,
    status: 'paid',
  });

  let receipt = null;
  try {
    receipt = await createCaReceipt({
      payment,
      invoice,
      paymentId: paymentRef,
      amountPaise: remainingPaise,
      paidAt,
    });
  } catch (receiptErr) {
    console.error('Error creating receipt for manual payment:', receiptErr);
  }

  invoice.paidPaise = invoice.totalPaise;
  invoice.status = 'paid';
  await invoice.save();

  if (invoice.client?.phone) {
    try {
      await sendPaymentConfirmationWhatsApp(invoice.client, invoice, receipt);
    } catch (_) {}
  }

  await auditCa(req, 'invoice.mark_paid', 'invoice', invoice._id, { invoiceNumber: invoice.invoiceNumber, amountPaise: remainingPaise, mode: paymentMode, reference: paymentRef });
  await dispatchCaWebhookEvent({ owner: req.caOwner, event: 'invoice.payment_recorded', resource: 'invoice', resourceId: invoice._id, clientId: invoice.client?._id || invoice.client, branchId: invoice.branchId });
  await publishOperationEvent({ owner: req.caOwner, client: invoice.client?._id || invoice.client, eventKey: `invoice:${invoice._id}:paid:${Date.now()}`, type: 'invoice.payment_recorded', source: 'staff', payload: { resourceId: String(invoice._id), invoiceId: String(invoice._id), invoiceStatus: 'paid', paidPaise: invoice.paidPaise } });

  res.json({ success: true, data: invoice, receipt });
};
