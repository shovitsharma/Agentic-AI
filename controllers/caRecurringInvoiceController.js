import mongoose from 'mongoose';
import CaRecurringInvoice from '../models/CaRecurringInvoice.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';
import { createCaRecurringInvoice } from '../services/caRecurringInvoices.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

export const listRecurringInvoices = async (req, res) => {
  const schedules = await CaRecurringInvoice.find({ owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) })
    .populate('client', 'name phone email')
    .populate('lastInvoice', 'invoiceNumber totalPaise status')
    .sort({ updatedAt: -1 })
    .lean();
  res.json({ success: true, data: { schedules } });
};

export const createRecurringInvoice = async (req, res) => {
  const clientId = validId(req.body?.client);
  if (req.caScopedClientIds && !req.caScopedClientIds.some((id) => String(id) === String(clientId))) throw new ErrorHandler(404, 'Client not found');
  const engagementId = req.body?.engagementId ? validId(req.body.engagementId) : null;
  const result = await createCaRecurringInvoice({ owner: req.caOwner, clientId, engagementId, input: req.body, createdBy: req.user?._id || null });
  if (!result.ok) throw new ErrorHandler(result.error === 'Client not found' || result.error.startsWith('Engagement') ? 404 : 400, result.error);
  await auditCa(req, 'invoice.recurring.create', 'recurringInvoice', result.schedule._id, { name: result.schedule.name, frequency: result.schedule.frequency });
  const schedule = await CaRecurringInvoice.findOne({ _id: result.schedule._id, owner: req.caOwner }).populate('client', 'name phone email').lean();
  res.status(201).json({ success: true, data: schedule });
};

export const updateRecurringInvoice = async (req, res) => {
  const schedule = await CaRecurringInvoice.findOne({ _id: validId(req.params.id), owner: req.caOwner, ...(req.caScopedClientIds ? { client: { $in: req.caScopedClientIds } } : {}) });
  if (!schedule) throw new ErrorHandler(404, 'Recurring invoice not found');
  if (schedule.status === 'cancelled') throw new ErrorHandler(409, 'Cancelled schedules cannot be changed');
  const status = String(req.body?.status || '');
  if (!['active', 'paused', 'cancelled'].includes(status)) throw new ErrorHandler(400, 'Choose active, paused, or cancelled');
  schedule.status = status;
  await schedule.save();
  await auditCa(req, 'invoice.recurring.update', 'recurringInvoice', schedule._id, { status });
  res.json({ success: true, data: schedule });
};
