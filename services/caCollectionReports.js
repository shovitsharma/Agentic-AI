import CaInvoice from '../models/CaInvoice.js';
import CaReceipt from '../models/CaReceipt.js';

export const getCaCollectionReport = async ({ owner, clientId = '', financialYear = '', invoicesModel = CaInvoice, receiptsModel = CaReceipt }) => {
  const filter = { owner, status: { $nin: ['draft', 'cancelled'] } };
  if (clientId) filter.client = clientId;
  if (financialYear) filter.financialYear = financialYear;
  const invoices = await invoicesModel.find(filter).populate('client', 'name phone email').sort({ createdAt: -1 }).lean();
  const invoiceIds = invoices.map((invoice) => invoice._id);
  const receipts = invoiceIds.length ? await receiptsModel.find({ owner, invoice: { $in: invoiceIds } }).select('invoice amountPaise refundedPaise').lean() : [];
  const receiptTotals = new Map();
  for (const receipt of receipts) {
    const key = String(receipt.invoice);
    receiptTotals.set(key, (receiptTotals.get(key) || 0) + Math.max(0, receipt.amountPaise - receipt.refundedPaise));
  }
  const clientTotals = new Map();
  const summary = { invoiceCount: 0, clientCount: 0, invoicedPaise: 0, collectedPaise: 0, paidPaise: 0, outstandingPaise: 0 };
  for (const invoice of invoices) {
    const clientIdString = String(invoice.client?._id || invoice.client);
    const row = clientTotals.get(clientIdString) || {
      clientId: clientIdString,
      clientName: invoice.client?.name || 'Client',
      invoiceCount: 0,
      invoicedPaise: 0,
      collectedPaise: 0,
      paidPaise: 0,
      outstandingPaise: 0,
    };
    const collected = receiptTotals.get(String(invoice._id)) || 0;
    const paid = Number(invoice.paidPaise || 0);
    const outstanding = Math.max(0, invoice.totalPaise - paid);
    row.invoiceCount += 1;
    row.invoicedPaise += invoice.totalPaise;
    row.collectedPaise += collected;
    row.paidPaise += paid;
    row.outstandingPaise += outstanding;
    clientTotals.set(clientIdString, row);
    summary.invoiceCount += 1;
    summary.invoicedPaise += invoice.totalPaise;
    summary.collectedPaise += collected;
    summary.paidPaise += paid;
    summary.outstandingPaise += outstanding;
  }
  const clients = [...clientTotals.values()].sort((a, b) => b.outstandingPaise - a.outstandingPaise || a.clientName.localeCompare(b.clientName));
  summary.clientCount = clients.length;
  summary.reconciled = summary.collectedPaise === summary.paidPaise;
  summary.receiptDifferencePaise = summary.paidPaise - summary.collectedPaise;
  return { summary, clients, filters: { clientId: clientId || null, financialYear: financialYear || null } };
};
