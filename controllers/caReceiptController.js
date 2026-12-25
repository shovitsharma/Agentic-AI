import mongoose from 'mongoose';
import CaReceipt from '../models/CaReceipt.js';
import CaInvoice from '../models/CaInvoice.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { buildCaReceiptPdf } from '../services/caReceipts.js';
import { getCaCollectionReport } from '../services/caCollectionReports.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

export const listCaReceipts = async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const filter = { owner: req.caOwner };
  if (req.query.invoice) filter.invoice = validId(req.query.invoice);
  if (req.query.client) {
    const invoices = await CaInvoice.find({ owner: req.caOwner, client: validId(req.query.client) }).select('_id').lean();
    filter.invoice = { $in: invoices.map((invoice) => invoice._id) };
  }
  const [receipts, total] = await Promise.all([
    CaReceipt.find(filter).populate({ path: 'invoice', select: 'invoiceNumber financialYear totalPaise' }).populate('client', 'name').populate({ path: 'payment', select: 'mode providerPaymentId' }).sort({ paidAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    CaReceipt.countDocuments(filter),
  ]);
  res.json({ success: true, data: { receipts, total, page, pages: Math.ceil(total / limit) } });
};

export const downloadCaReceipt = async (req, res) => {
  const receipt = await CaReceipt.findOne({ _id: validId(req.params.id), owner: req.caOwner })
    .populate('invoice', 'invoiceNumber financialYear')
    .populate('client', 'name phone email');
  if (!receipt) throw new ErrorHandler(404, 'Receipt not found');
  const pdf = buildCaReceiptPdf(receipt.toObject());
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${receipt.receiptNumber.replace(/[^a-zA-Z0-9-]/g, '-')}.pdf"`);
  res.setHeader('Content-Length', pdf.length);
  res.send(pdf);
};

export const caCollectionReport = async (req, res) => {
  const clientId = req.query.client ? validId(req.query.client) : '';
  const financialYear = String(req.query.financialYear || '').trim();
  if (financialYear && !/^\d{4}-\d{2}$/.test(financialYear)) throw new ErrorHandler(400, 'Financial year must look like 2026-27');
  const report = await getCaCollectionReport({ owner: req.caOwner, clientId, financialYear });
  res.json({ success: true, data: report });
};
