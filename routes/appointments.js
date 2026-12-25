import express from 'express';
import mongoose from 'mongoose';
import verifyJWT from '../middleware/verifyJWT.js';
import Appointment from '../models/Appointment.js';
import BookingSettings from '../models/BookingSettings.js';
import Client from '../models/Client.js';
import CallLog from '../models/CallLogs.js';
import User from '../models/User.js';
import Flow from '../models/Flow.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { BookingError, readSlots, holdSlot, confirmSlot, cancelAppointment, rescheduleAppointment } from '../services/appointments.js';
import { sendAppointmentReminder } from '../schedulers/appointmentReminders.js';

const router = express.Router();
router.use(verifyJWT);
router.use(async (req, res, next) => {
  try {
    await Promise.all([Appointment.init(), Client.init(), BookingSettings.init()]);
    const freshUser = await User.findById(req.user._id).select('_id workspaceId appointmentRole appointmentActive').lean();
    if (!freshUser) return res.status(403).json({ success: false, code: 'forbidden' });
    req.bookingOwner = freshUser.workspaceId || freshUser._id;
    req.bookingActor = req.isServiceCall ? `ai:${req.user._id}` : req.impersonation ? `super_admin:${req.actor._id}` : `user:${req.user._id}`;
    const isOwner = String(req.bookingOwner) === String(freshUser._id);
    req.bookingCanWrite = (isOwner || freshUser.appointmentRole === 'receptionist') && freshUser.appointmentActive !== false;
    req.bookingCanManage = isOwner && !req.isServiceCall;
    if (!isOwner && freshUser.appointmentActive === false) return res.status(403).json({ success: false, code: 'staff_inactive' });
    next();
  } catch (error) { next(error); }
});

const handle = (fn) => async (req, res, next) => {
  try { await fn(req, res); }
  catch (error) {
    if (error instanceof BookingError) return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    if (error.code === 11000) return res.status(409).json({ success: false, code: 'conflict', message: 'This record already exists.' });
    next(error);
  }
};
const writable = (req, res, next) => req.bookingCanWrite ? next() : res.status(403).json({ success: false, code: 'forbidden' });
const manageable = (req, res, next) => req.bookingCanManage ? next() : res.status(403).json({ success: false, code: 'forbidden' });
const validId = (id) => { if (!mongoose.isValidObjectId(id)) throw new BookingError('invalid_id', 'Invalid record ID.'); return id; };

router.get('/access', (req, res) => res.json({ success: true, data: { canWrite: req.bookingCanWrite, canManage: req.bookingCanManage } }));
router.get('/slots', handle(async (req, res) => res.json({ success: true, data: await readSlots(req.bookingOwner, String(req.query.date || '')) })));
router.get('/settings', handle(async (req, res) => {
  const row = await BookingSettings.findOne({ owner: req.bookingOwner }).lean();
  res.json({ success: true, data: row ? { ...row, purposes: row.purposes || [] } : { timezone: 'Asia/Kolkata', open: '09:00', close: '17:00', slotMinutes: 30, openDays: [1, 2, 3, 4, 5, 6], closedDates: [], purposes: [], reminderHours: 24, reminderAgentId: null, confirmationDelayMinutes: 5, confirmationAgentId: null } });
}));
router.patch('/settings', manageable, handle(async (req, res) => {
  const { open, close, slotMinutes, openDays, closedDates, purposes, reminderHours, reminderAgentId } = req.body;
  const confirmationDelayMinutes = req.body.confirmationDelayMinutes ?? 5;
  const confirmationAgentId = req.body.confirmationAgentId ?? null;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(open) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(close) || open >= close || ![15, 30, 60].includes(slotMinutes) || !Number.isInteger(reminderHours) || reminderHours < 1 || reminderHours > 168) throw new BookingError('invalid_settings', 'Check opening hours, slot length, and reminder time.');
  if (!Number.isInteger(confirmationDelayMinutes) || confirmationDelayMinutes < 1 || confirmationDelayMinutes > 120) throw new BookingError('invalid_settings', 'Confirmation delay must be 1 to 120 minutes.');
  if (!Array.isArray(openDays) || !openDays.length || openDays.some((day) => !Number.isInteger(day) || day < 0 || day > 6) || !Array.isArray(closedDates) || closedDates.length > 100 || closedDates.some((day) => !/^\d{4}-\d{2}-\d{2}$/.test(day))) throw new BookingError('invalid_settings', 'Check open days and closed dates.');
  if (reminderAgentId && (!mongoose.isValidObjectId(reminderAgentId) || !await Flow.exists({ _id: reminderAgentId, user_id: req.bookingOwner, production: { $ne: false }, paused: { $ne: true } }))) throw new BookingError('invalid_agent', 'Choose an active, published employee for reminder calls.');
  if (confirmationAgentId && (!mongoose.isValidObjectId(confirmationAgentId) || !await Flow.exists({ _id: confirmationAgentId, user_id: req.bookingOwner, outbound_mode: 'static', production: { $ne: false }, paused: { $ne: true } }))) throw new BookingError('invalid_agent', 'Choose an active, published static employee for booking confirmation recordings.');
  const current = await BookingSettings.findOne({ owner: req.bookingOwner }).select('slotMinutes purposes').lean();
  const purposeOptions = purposes === undefined ? (current?.purposes || []) : purposes;
  if (!Array.isArray(purposeOptions) || purposeOptions.length > 20 || purposeOptions.some((value) => typeof value !== 'string' || !value.trim() || value.trim().length > 80)) throw new BookingError('invalid_purposes', 'Add up to 20 purposes, each 80 characters or fewer.');
  const cleanPurposes = purposeOptions.map((value) => value.trim());
  if (new Set(cleanPurposes.map((value) => value.toLowerCase())).size !== cleanPurposes.length) throw new BookingError('invalid_purposes', 'Appointment purposes must be unique.');
  if (slotMinutes !== (current?.slotMinutes || 30) && await Appointment.exists({ owner: req.bookingOwner, status: { $in: ['held', 'confirmed'] }, start: { $gt: new Date() } })) throw new BookingError('active_slots', 'Cancel or complete future appointments before changing slot length.', 409);
  const update = { $set: { open, close, slotMinutes, openDays, closedDates, purposes: cleanPurposes, reminderHours, reminderAgentId: reminderAgentId || null, confirmationDelayMinutes, confirmationAgentId: confirmationAgentId || null } };
  const value = await BookingSettings.findOneAndUpdate({ owner: req.bookingOwner }, update, { upsert: true, new: true, runValidators: true });
  res.json({ success: true, data: value });
}));
router.get('/clients', handle(async (req, res) => {
  const search = String(req.query.search || '').trim().slice(0, 80);
  const digits = search.replace(/\D/g, '');
  const clauses = [{ name: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }];
  if (digits) clauses.push({ phone: { $regex: digits } });
  const rows = await Client.find({ owner: req.bookingOwner, ...(search ? { $or: clauses } : {}) }).sort({ updatedAt: -1 }).limit(30).lean();
  res.json({ success: true, data: rows });
}));
router.post('/clients', writable, handle(async (req, res) => {
  const phone = normalizePhoneNumber(req.body.phone);
  if (!phone || !String(req.body.name || '').trim()) throw new BookingError('invalid_client', 'Name and valid phone are required.');
  const row = await Client.findOneAndUpdate({ owner: req.bookingOwner, phone }, { $set: { name: String(req.body.name).trim(), email: String(req.body.email || '').trim(), notes: String(req.body.notes || '').trim(), reminderConsent: true } }, { upsert: true, new: true, runValidators: true });
  res.json({ success: true, data: row });
}));
router.delete('/clients/:id', writable, handle(async (req, res) => {
  const client = await Client.findOne({ _id: validId(req.params.id), owner: req.bookingOwner }).select('_id');
  if (!client) throw new BookingError('not_found', 'Client not found.');
  // Past history stays; only upcoming confirmed visits are cancelled.
  const upcoming = await Appointment.find({ owner: req.bookingOwner, client: client._id, status: 'confirmed', start: { $gt: new Date() } }).select('_id').lean();
  for (const appt of upcoming) {
    try { await cancelAppointment({ owner: req.bookingOwner, appointmentId: String(appt._id), actor: req.bookingActor }); } catch { /* already settled */ }
  }
  await Client.deleteOne({ _id: client._id });
  res.json({ success: true, data: { deleted: true, cancelledAppointments: upcoming.length } });
}));
router.get('/summary', handle(async (req, res) => {
  const from = new Date(String(req.query.from || ''));
  const to = new Date(String(req.query.to || ''));
  if (isNaN(+from) || isNaN(+to) || to <= from || to - from > 366 * 86400_000) throw new BookingError('invalid_range', 'Choose a range up to one year.');
  const rows = await Appointment.aggregate([
    { $match: { owner: req.bookingOwner, start: { $gte: from, $lt: to }, status: { $ne: 'held' } } },
    { $group: { _id: null, total: { $sum: 1 }, confirmed: { $sum: { $cond: [{ $eq: ['$status', 'confirmed'] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } }, ai: { $sum: { $cond: [{ $eq: ['$source', 'ai'] }, 1, 0] } }, manual: { $sum: { $cond: [{ $eq: ['$source', 'manual'] }, 1, 0] } }, remindersStarted: { $sum: { $cond: [{ $eq: ['$reminderState', 'sent'] }, 1, 0] } }, remindersFailed: { $sum: { $cond: [{ $in: ['$reminderState', ['failed', 'review']] }, 1, 0] } } } },
  ]);
  res.json({ success: true, data: rows[0] || { total: 0, confirmed: 0, cancelled: 0, ai: 0, manual: 0, remindersStarted: 0, remindersFailed: 0 } });
}));
router.get('/', handle(async (req, res) => {
  const from = new Date(String(req.query.from || ''));
  const to = new Date(String(req.query.to || ''));
  if (isNaN(+from) || isNaN(+to) || to <= from || to - from > 62 * 86400_000) throw new BookingError('invalid_range', 'Choose a range up to 62 days.');
  const rows = await Appointment.find({ owner: req.bookingOwner, start: { $gte: from, $lt: to }, status: { $ne: 'held' } }).populate('client', 'name phone email reminderConsent').sort({ start: 1 }).limit(2000).lean();
  const rooms = rows.map((row) => row.reminderCallId).filter(Boolean);
  const calls = rooms.length ? await CallLog.find({ room_name: { $in: rooms } }).select('room_name call_status answered call_duration_seconds').lean() : [];
  const byRoom = new Map(calls.map((call) => [call.room_name, call]));
  res.json({ success: true, data: rows.map((row) => ({ ...row, reminderCallStatus: byRoom.get(row.reminderCallId)?.call_status || null })) });
}));
router.get('/by-phone/:phone', handle(async (req, res) => {
  const phone = normalizePhoneNumber(req.params.phone);
  if (!phone) throw new BookingError('invalid_phone', 'Invalid phone number.');
  const clients = await Client.find({ owner: req.bookingOwner, phone }).select('_id').lean();
  const rows = clients.length
    ? await Appointment.find({ owner: req.bookingOwner, client: { $in: clients.map((c) => c._id) }, status: 'confirmed', start: { $gt: new Date() } })
      .populate('client', 'name phone reminderConsent').sort({ start: 1 }).limit(5).lean()
    : [];
  res.json({ success: true, data: rows });
}));
router.post('/holds', writable, handle(async (req, res) => {
  const row = await holdSlot({ owner: req.bookingOwner, date: req.body.date, time: req.body.time, source: req.isServiceCall ? 'ai' : 'manual', actor: req.bookingActor, requestKey: String(req.headers['idempotency-key'] || '').slice(0, 120) || undefined });
  res.status(201).json({ success: true, data: row });
}));
router.post('/confirm', writable, handle(async (req, res) => {
  const row = await confirmSlot({ owner: req.bookingOwner, appointmentId: validId(req.body.appointmentId), holdToken: String(req.body.holdToken || ''), client: req.body.client, purpose: req.body.purpose, notes: req.body.notes, actor: req.bookingActor, callId: req.isServiceCall ? String(req.body.callId || '') : '', reminderMode: req.body.reminderMode });
  res.json({ success: true, data: row });
}));
router.post('/:id/release', writable, handle(async (req, res) => {
  const row = await Appointment.findOneAndUpdate({ _id: validId(req.params.id), owner: req.bookingOwner, holdToken: String(req.body.holdToken || ''), status: 'held' }, { $set: { status: 'cancelled' }, $push: { history: { at: new Date(), action: 'released', actor: req.bookingActor } } }, { new: true });
  res.json({ success: true, data: { released: !!row } });
}));
router.post('/:id/cancel', writable, handle(async (req, res) => res.json({ success: true, data: await cancelAppointment({ owner: req.bookingOwner, appointmentId: validId(req.params.id), actor: req.bookingActor }) })));
router.post('/:id/reschedule', writable, handle(async (req, res) => res.json({ success: true, data: await rescheduleAppointment({ owner: req.bookingOwner, appointmentId: validId(req.params.id), date: req.body.date, time: req.body.time, actor: req.bookingActor }) })));
router.patch('/:id/reminder', writable, handle(async (req, res) => {
  if (!['off', 'automated'].includes(req.body.mode)) throw new BookingError('invalid_reminder', 'Invalid reminder mode.');
  let reminderSettings = null;
  if (req.body.mode === 'automated') {
    reminderSettings = await BookingSettings.findOne({ owner: req.bookingOwner }).select('reminderAgentId reminderHours').lean();
    const reminderAgentReady = reminderSettings?.reminderAgentId && await Flow.exists({ _id: reminderSettings.reminderAgentId, user_id: req.bookingOwner, production: { $ne: false }, paused: { $ne: true } });
    if (!reminderAgentReady) throw new BookingError('invalid_reminder_agent', 'Choose an active voice employee in Booking Settings before enabling automatic reminders.', 409);
  }
  const row = await Appointment.findOne({ _id: validId(req.params.id), owner: req.bookingOwner, status: 'confirmed' }).populate('client');
  if (!row) throw new BookingError('not_found', 'Appointment not found.', 404);
  row.reminderMode = req.body.mode;
  // Re-enabling a completed reminder must not create a duplicate call.
  // A failed launch with no call ID can be safely retried after fixing settings.
  if (req.body.mode === 'automated' && row.reminderState === 'failed' && !row.reminderCallId) {
    row.reminderState = 'none';
    row.reminderError = undefined;
  }
  if (req.body.mode === 'automated' && row.reminderState === 'none') {
    row.reminderAt = new Date(row.start.getTime() - (reminderSettings?.reminderHours || 24) * 3600_000);
    row.reminderError = undefined;
  }
  row.history.push({ at: new Date(), action: `reminder_${req.body.mode}`, actor: req.bookingActor });
  await row.save();
  res.json({ success: true, data: row });
}));
router.post('/:id/remind-now', writable, handle(async (req, res) => {
  const row = await Appointment.findOneAndUpdate({ _id: validId(req.params.id), owner: req.bookingOwner, status: 'confirmed', manualReminderState: { $ne: 'dialing' }, $or: [{ manualReminderAt: { $exists: false } }, { manualReminderAt: { $lte: new Date(Date.now() - 2 * 60_000) } }] }, { $set: { manualReminderState: 'dialing', manualReminderAt: new Date() } }, { new: true });
  if (!row) throw new BookingError('not_available', 'Appointment is unavailable or a reminder is already starting.', 409);
  try { res.json({ success: true, data: await sendAppointmentReminder(row, true) }); }
  catch (error) { throw new BookingError('reminder_failed', error.message, 503); }
}));
router.get('/staff', manageable, handle(async (req, res) => {
  const rows = await User.find({ $or: [{ _id: req.bookingOwner }, { workspaceId: req.bookingOwner }] }).select('name email appointmentRole appointmentActive').lean();
  res.json({ success: true, data: rows.map((row) => ({ ...row, appointmentRole: String(row._id) === String(req.bookingOwner) ? 'owner' : row.appointmentRole })) });
}));
router.post('/staff', manageable, handle(async (req, res) => {
  const { name, email, password } = req.body;
  if (!String(name || '').trim() || !/^\S+@\S+\.\S+$/.test(String(email || '')) || String(password || '').length < 10) throw new BookingError('invalid_staff', 'Name, email, and a password of at least 10 characters are required.');
  const row = await User.create({ name, email, password, workspaceId: req.bookingOwner, appointmentRole: 'receptionist' });
  res.status(201).json({ success: true, data: { _id: row._id, name: row.name, email: row.email, appointmentRole: row.appointmentRole } });
}));
router.patch('/staff/:id', manageable, handle(async (req, res) => {
  const patch = {};
  if (req.body.appointmentRole !== undefined) {
    if (!['receptionist', 'viewer'].includes(req.body.appointmentRole)) throw new BookingError('invalid_role', 'Invalid staff role.');
    patch.appointmentRole = req.body.appointmentRole;
  }
  if (req.body.appointmentActive !== undefined) patch.appointmentActive = !!req.body.appointmentActive;
  const row = await User.findOneAndUpdate({ _id: validId(req.params.id), workspaceId: req.bookingOwner }, { $set: patch }, { new: true, runValidators: true }).select('name email appointmentRole appointmentActive');
  if (!row) throw new BookingError('not_found', 'Staff member not found.', 404);
  res.json({ success: true, data: row });
}));

export default router;
