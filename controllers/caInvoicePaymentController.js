import mongoose from 'mongoose';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { createCaInvoicePayment, listCaInvoicePayments } from '../services/caInvoicePayments.js';
import CaInvoice from '../models/CaInvoice.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

export const createInvoicePayment = async (req, res) => {
  const invoiceId = validId(req.params.id);
  if (req.caScopedClientIds && !await CaInvoice.exists({ _id: invoiceId, owner: req.caOwner, client: { $in: req.caScopedClientIds } })) throw new ErrorHandler(404, 'Invoice not found');
  const result = await createCaInvoicePayment({ owner: req.caOwner, invoiceId, mode: req.body?.mode, amountPaise: req.body?.amountPaise, requestKey: req.body?.requestKey });
  if (!result.reused) await auditCa(req, 'invoice.payment_option.create', 'invoice', invoiceId, { mode: result.payment.mode, amountPaise: result.payment.amountPaise, providerId: result.payment.providerOrderId || result.payment.providerLinkId || result.payment.providerQrCodeId });
  res.status(result.reused ? 200 : 201).json({ success: true, data: { payment: result.payment, keyId: result.keyId, reused: result.reused } });
};

export const listInvoicePayments = async (req, res) => {
  const invoiceId = validId(req.params.id);
  if (req.caScopedClientIds && !await CaInvoice.exists({ _id: invoiceId, owner: req.caOwner, client: { $in: req.caScopedClientIds } })) throw new ErrorHandler(404, 'Invoice not found');
  const payments = await listCaInvoicePayments({ owner: req.caOwner, invoiceId });
  res.json({ success: true, data: { payments } });
};
