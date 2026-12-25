import CaReceipt from '../models/CaReceipt.js';
import CaReceiptSequence from '../models/CaReceiptSequence.js';

export const allocateReceiptNumber = async ({ owner, financialYear, session }) => {
  let row;
  try {
    row = await CaReceiptSequence.findOneAndUpdate(
      { owner, financialYear },
      { $inc: { nextNumber: 1 }, $setOnInsert: { owner, financialYear } },
      { new: true, upsert: true, setDefaultsOnInsert: true, session },
    );
  } catch (error) {
    if (error?.code !== 11000) throw error;
    row = await CaReceiptSequence.findOneAndUpdate({ owner, financialYear }, { $inc: { nextNumber: 1 } }, { new: true, session });
  }
  if (!row) throw new Error('Could not allocate a receipt number');
  return `RCP/${financialYear}/${String(row.nextNumber).padStart(5, '0')}`;
};

export const createCaReceipt = async ({ payment, invoice, paymentId, amountPaise, paidAt = new Date(), session }) => {
  const providerPaymentId = String(paymentId || `event-${payment._id}-${Date.now()}`);
  const existing = await CaReceipt.findOne({ providerPaymentId }).session(session);
  if (existing) return existing;
  const receiptNumber = await allocateReceiptNumber({ owner: payment.owner, financialYear: invoice.financialYear, session });
  return CaReceipt.create([{
    owner: payment.owner,
    invoice: invoice._id,
    client: invoice.client,
    payment: payment._id,
    providerPaymentId,
    receiptNumber,
    financialYear: invoice.financialYear,
    amountPaise,
    paidAt,
  }], { session }).then((rows) => rows[0]);
};

export const buildCaReceiptPdf = (receipt) => {
  const text = (value) => String(value ?? '').normalize('NFKD').replace(/[^\x20-\x7E]/g, '?').replace(/[()\\]/g, '\\$&').slice(0, 180);
  const money = (paise) => `INR ${(Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const date = (value) => value ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '';
  const lines = [
    'Tezcall CA', 'PAYMENT RECEIPT', '',
    `Receipt number: ${receipt.receiptNumber}`,
    `Invoice number: ${receipt.invoice?.invoiceNumber || 'Invoice'}`,
    `Client: ${receipt.client?.name || 'Client'}`,
    `Payment date: ${date(receipt.paidAt)}`,
    `Payment reference: ${receipt.providerPaymentId}`,
    `Amount received: ${money(receipt.amountPaise)}`,
    `Refunded: ${money(receipt.refundedPaise)}`,
    `Net received: ${money(receipt.amountPaise - receipt.refundedPaise)}`,
    `Status: ${String(receipt.status || 'paid').replaceAll('_', ' ').toUpperCase()}`,
    '', 'This receipt confirms the payment recorded against the invoice above.',
  ];
  const content = lines.map((line, index) => `BT /F1 ${index < 2 ? 16 : 10} Tf 48 ${790 - index * 28} Td (${text(line)}) Tj ET`).join('\n');
  const objects = [
    null,
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>`,
    `<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) { offsets[id] = Buffer.byteLength(pdf, 'ascii'); pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`; }
  const xref = Buffer.byteLength(pdf, 'ascii'); pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'ascii');
};
