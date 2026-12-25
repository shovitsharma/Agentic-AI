import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaLead from '../models/CaLead.js';
import CaReceipt from '../models/CaReceipt.js';
import CaTask from '../models/CaTask.js';
import User from '../models/User.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { serializeChecklist } from '../services/caChecklist.js';

const dateFilter = (query) => {
  const today = new Date();
  const to = query.to ? String(query.to) : today.toISOString().slice(0, 10);
  const from = query.from ? String(query.from) : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - 89)).toISOString().slice(0, 10);
  const validDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));
  if (!validDate(from) || !validDate(to)) throw new ErrorHandler(400, 'Dates must use YYYY-MM-DD format');
  const start = new Date(`${from}T00:00:00.000Z`);
  const end = new Date(`${to}T00:00:00.000Z`);
  if (start > end || (end - start) / 86400000 > 366) throw new ErrorHandler(400, 'Choose a date range of up to one year');
  end.setUTCDate(end.getUTCDate() + 1);
  return { from, to, start, end };
};

const grouped = async (model, match, field) => model.aggregate([
  { $match: match }, { $group: { _id: field, count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } },
]);

export const getCaReports = async (req, res) => {
  const owner = new mongoose.Types.ObjectId(String(req.caOwner));
  const { from, to, start, end } = dateFilter(req.query || {});
  const activeClientMatch = { owner, archivedAt: null };
  if (req.caScopedClientIds) activeClientMatch._id = { $in: req.caScopedClientIds };
  const leadMatch = { owner, archivedAt: null, createdAt: { $gte: start, $lt: end } };
  if (Object.keys(req.caBranchScope || {}).length) Object.assign(leadMatch, req.caBranchScope);
  const taskMatch = { owner, archivedAt: null };
  if (Object.keys(req.caBranchScope || {}).length) Object.assign(taskMatch, req.caBranchScope);
  const invoiceMatch = { owner, status: { $nin: ['draft', 'cancelled'] }, issuedAt: { $gte: start, $lt: end } };
  if (req.caScopedClientIds) invoiceMatch.client = { $in: req.caScopedClientIds };
  const receiptMatch = { owner, paidAt: { $gte: start, $lt: end } };
  if (req.caScopedClientIds) receiptMatch.client = { $in: req.caScopedClientIds };
  const [newClients, clientStages, leadStatuses, leadSources, taskRows, docRows, complianceEngagements, invoiceTotals, receiptTotals] = await Promise.all([
    CaClient.countDocuments({ ...activeClientMatch, createdAt: { $gte: start, $lt: end } }),
    grouped(CaClient, activeClientMatch, '$stage'),
    grouped(CaLead, leadMatch, '$status'),
    CaLead.aggregate([{ $match: leadMatch }, { $group: { _id: '$source', total: { $sum: 1 }, converted: { $sum: { $cond: [{ $eq: ['$status', 'converted'] }, 1, 0] } } } }, { $sort: { total: -1, _id: 1 } }]),
    CaTask.aggregate([{ $match: taskMatch }, { $group: { _id: '$assignee', open: { $sum: { $cond: [{ $ne: ['$status', 'done'] }, 1, 0] } }, completed: { $sum: { $cond: [{ $eq: ['$status', 'done'] }, 1, 0] } }, overdue: { $sum: { $cond: [{ $and: [{ $ne: ['$status', 'done'] }, { $ne: ['$dueAt', null] }, { $lt: ['$dueAt', new Date()] }] }, 1, 0] } } } }, { $sort: { open: -1 } }]),
    CaClient.aggregate([{ $match: activeClientMatch }, { $unwind: '$receivedDocs' }, { $match: { 'receivedDocs.receivedAt': { $gte: start, $lt: end } } }, { $group: { _id: { docType: '$receivedDocs.docType', status: '$receivedDocs.status' }, count: { $sum: 1 } } }]),
    CaEngagement.find({ owner, archivedAt: null, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) }).select('client docChecklist').populate('client', 'receivedDocs').lean(),
    CaInvoice.aggregate([{ $match: invoiceMatch }, { $group: { _id: null, invoiceCount: { $sum: 1 }, invoicedPaise: { $sum: '$totalPaise' }, paidPaise: { $sum: '$paidPaise' } } }]),
    CaReceipt.aggregate([{ $match: receiptMatch }, { $group: { _id: null, receiptCount: { $sum: 1 }, grossPaise: { $sum: '$amountPaise' }, refundedPaise: { $sum: '$refundedPaise' } } }]),
  ]);
  const members = await User.find({ _id: { $in: taskRows.map((row) => row._id).filter(Boolean) } }).select('name').lean();
  const memberNames = new Map(members.map((member) => [String(member._id), member.name]));
  const docsByType = new Map();
  let received = 0; let verified = 0; let rejected = 0;
  for (const row of docRows) {
    const type = row._id.docType || 'Other';
    const summary = docsByType.get(type) || { docType: type, received: 0, verified: 0, rejected: 0 };
    summary[row._id.status] = (summary[row._id.status] || 0) + row.count;
    docsByType.set(type, summary);
    received += row.count;
    if (row._id.status === 'verified') verified += row.count;
    if (row._id.status === 'rejected') rejected += row.count;
  }
  let requestedDocs = 0; let pendingDocs = 0; let waivedDocs = 0; let compliantDocs = 0;
  for (const engagement of complianceEngagements) {
    const checklist = serializeChecklist(engagement.docChecklist || [], engagement.client?.receivedDocs || []);
    for (const item of checklist) {
      if (item.status === 'waived') { waivedDocs += 1; continue; }
      requestedDocs += 1;
      if (item.status === 'verified') compliantDocs += 1;
      if (['required', 'requested', 'sent', 'rejected'].includes(item.status)) pendingDocs += 1;
    }
  }
  const invoice = invoiceTotals[0] || { invoiceCount: 0, invoicedPaise: 0, paidPaise: 0 };
  const receipt = receiptTotals[0] || { receiptCount: 0, grossPaise: 0, refundedPaise: 0 };
  const leadsTotal = leadStatuses.reduce((sum, row) => sum + row.count, 0);
  const leadsConverted = leadStatuses.find((row) => row._id === 'converted')?.count || 0;
  res.json({ success: true, data: {
    filters: { from, to },
    clients: { newCount: newClients, stages: clientStages.map(({ _id, count }) => ({ stage: _id || 'unknown', count })) },
    leads: { total: leadsTotal, converted: leadsConverted, conversionRate: leadsTotal ? Math.round(leadsConverted * 1000 / leadsTotal) / 10 : 0, statuses: leadStatuses.map(({ _id, count }) => ({ status: _id || 'unknown', count })), bySource: leadSources.map(({ _id, total, converted }) => ({ source: _id || 'unknown', total, converted })) },
    workload: taskRows.map((row) => ({ assigneeId: row._id, assignee: row._id ? memberNames.get(String(row._id)) || 'Former team member' : 'Unassigned', open: row.open, overdue: row.overdue, completed: row.completed })),
    documents: { received, verified, rejected, byType: [...docsByType.values()].sort((a, b) => a.docType.localeCompare(b.docType)) },
    compliance: { requestedDocs, compliantDocs, pendingDocs, waivedDocs, completionRate: requestedDocs ? Math.round(compliantDocs * 1000 / requestedDocs) / 10 : 0 },
    finance: { invoiceCount: invoice.invoiceCount, invoicedPaise: invoice.invoicedPaise, paidPaise: invoice.paidPaise, outstandingPaise: Math.max(0, invoice.invoicedPaise - invoice.paidPaise), receiptCount: receipt.receiptCount, collectedPaise: Math.max(0, receipt.grossPaise - receipt.refundedPaise), refundedPaise: receipt.refundedPaise },
  } });
};
