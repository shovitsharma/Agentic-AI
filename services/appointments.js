import crypto from 'crypto';
import mongoose from 'mongoose';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import Appointment from '../models/Appointment.js';
import BookingSettings from '../models/BookingSettings.js';
import Client from '../models/Client.js';
import { normalizePhoneNumber } from '../utils/phone.js';

dayjs.extend(utc);
dayjs.extend(timezone);

export class BookingError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

export const settingsFor = async (owner) => (await BookingSettings.findOne({ owner }).lean()) || {
  timezone: 'Asia/Kolkata', open: '09:00', close: '17:00', slotMinutes: 30, reminderHours: 24, openDays: [1, 2, 3, 4, 5, 6], closedDates: [], purposes: [],
};

const localDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && dayjs(value).format('YYYY-MM-DD') === value;
const localTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);

export function slotFromInput(settings, date, time) {
  if (!localDate(date) || !localTime(time)) throw new BookingError('invalid_slot', 'Use YYYY-MM-DD and HH:mm.');
  if (time < settings.open || time >= settings.close) throw new BookingError('closed', 'Outside booking hours.');
  const opening = Number(settings.open.slice(0, 2)) * 60 + Number(settings.open.slice(3));
  const chosen = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const closing = Number(settings.close.slice(0, 2)) * 60 + Number(settings.close.slice(3));
  if ((chosen - opening) % settings.slotMinutes || chosen + settings.slotMinutes > closing) {
    throw new BookingError('invalid_slot', 'Choose an available slot start.');
  }
  const start = dayjs.tz(`${date} ${time}`, 'YYYY-MM-DD HH:mm', settings.timezone);
  if (start.format('YYYY-MM-DD HH:mm') !== `${date} ${time}` || !start.isValid()) {
    throw new BookingError('invalid_slot', 'Invalid local date or time.');
  }
  if (start.valueOf() < Date.now() + 5 * 60_000) throw new BookingError('past_slot', 'Choose a future slot.');
  if (start.valueOf() > Date.now() + 90 * 86400_000) throw new BookingError('too_far', 'Choose a date within 90 days.');
  if (!settings.openDays.includes(start.day()) || settings.closedDates.includes(date)) throw new BookingError('closed', 'Booking is closed on that date.');
  return { start: start.toDate(), end: start.add(settings.slotMinutes, 'minute').toDate() };
}

export async function readSlots(owner, date) {
  const settings = await settingsFor(owner);
  if (!localDate(date)) throw new BookingError('invalid_date', 'Use YYYY-MM-DD.');
  const day = dayjs.tz(`${date} 12:00`, 'YYYY-MM-DD HH:mm', settings.timezone);
  const details = { date, timezone: settings.timezone, slotMinutes: settings.slotMinutes, purposes: settings.purposes || [] };
  if (day.valueOf() > Date.now() + 90 * 86400_000) return { ...details, slots: [] };
  if (!settings.openDays.includes(day.day()) || settings.closedDates.includes(date)) return { ...details, slots: [] };
  const opening = Number(settings.open.slice(0, 2)) * 60 + Number(settings.open.slice(3));
  const closing = Number(settings.close.slice(0, 2)) * 60 + Number(settings.close.slice(3));
  const starts = [];
  for (let m = opening; m + settings.slotMinutes <= closing; m += settings.slotMinutes) {
    const time = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const local = dayjs.tz(`${date} ${time}`, 'YYYY-MM-DD HH:mm', settings.timezone);
    if (local.format('YYYY-MM-DD HH:mm') === `${date} ${time}` && local.valueOf() > Date.now() + 5 * 60_000) {
      starts.push({ time, start: local.toDate() });
    }
  }
  const rows = starts.length ? await Appointment.find({ owner, resource: 'default', start: { $in: starts.map((s) => s.start) }, status: { $in: ['held', 'confirmed'] } }).select('start status holdExpiresAt').lean() : [];
  const occupied = new Map(rows.map((r) => [r.start.getTime(), r]));
  const now = Date.now();
  return { ...details,
    slots: starts.map((s) => ({ time: s.time, start: s.start, available: !occupied.has(s.start.getTime()) || (occupied.get(s.start.getTime()).status === 'held' && occupied.get(s.start.getTime()).holdExpiresAt <= now) })) };
}

export async function holdSlot({ owner, date, time, source, actor, requestKey }) {
  const settings = await settingsFor(owner);
  const { start, end } = slotFromInput(settings, date, time);
  if (requestKey) {
    const previous = await Appointment.findOne({ owner, requestKey, status: 'held' }).select('+holdToken').lean();
    if (previous && previous.holdExpiresAt > new Date()) return { appointmentId: previous._id, holdToken: previous.holdToken, holdExpiresAt: previous.holdExpiresAt };
  }
  const holdToken = crypto.randomBytes(24).toString('hex');
  const holdExpiresAt = new Date(Date.now() + 5 * 60_000);
  const data = { owner, resource: 'default', start, end, timezone: settings.timezone, status: 'held', source, actor, holdToken, holdExpiresAt, ...(requestKey ? { requestKey } : {}), history: [{ at: new Date(), action: 'held', actor }] };
  try {
    let row = await Appointment.findOneAndUpdate({ owner, resource: 'default', start, status: 'held', holdExpiresAt: { $lte: new Date() } }, { $set: data }, { new: true });
    if (!row) row = await Appointment.create(data);
    return { appointmentId: row._id, holdToken, holdExpiresAt };
  } catch (error) {
    if (error.code === 11000) throw new BookingError('slot_unavailable', 'That time was just taken. Please choose another.', 409);
    throw error;
  }
}

export async function confirmSlot({ owner, appointmentId, holdToken, client, purpose, notes = '', actor, callId = '', reminderMode = 'automated' }) {
  if (!client?.name?.trim()) throw new BookingError('invalid_client', 'Client name is required.');
  const phone = normalizePhoneNumber(client.phone);
  if (!phone) throw new BookingError('invalid_client', 'Valid client phone is required.');
  if (!['off', 'automated'].includes(reminderMode)) throw new BookingError('invalid_reminder', 'Invalid reminder mode.');
  const existing = await Appointment.findOne({ _id: appointmentId, owner, holdToken, status: 'confirmed' }).select('+holdToken').lean();
  if (existing) return existing;
  if (purpose != null && typeof purpose !== 'string') throw new BookingError('invalid_purpose', 'Appointment purpose must be text.');
  if (typeof purpose === 'string' && purpose.trim().length > 100) throw new BookingError('invalid_purpose', 'Appointment purpose must be 100 characters or fewer.');
  if (typeof notes === 'string' && notes.trim().length > 500) throw new BookingError('invalid_notes', 'Appointment notes must be 500 characters or fewer.');
  const held = await Appointment.findOne({ _id: appointmentId, owner, holdToken, status: 'held', holdExpiresAt: { $gt: new Date() } }).select('start').lean();
  if (!held) throw new BookingError('hold_expired', 'The slot hold expired. Please choose a new time.', 409);
  const settings = await settingsFor(owner);
  const requestedPurpose = typeof purpose === 'string' ? purpose.trim() : '';
  if (settings.purposes?.length && !requestedPurpose) throw new BookingError('invalid_purpose', 'Choose an appointment purpose.');
  const configuredPurpose = requestedPurpose ? settings.purposes?.find((value) => value.toLowerCase() === requestedPurpose.toLowerCase()) : null;
  if (requestedPurpose && settings.purposes?.length && !configuredPurpose) throw new BookingError('invalid_purpose', 'Choose a configured appointment purpose.');
  const person = await Client.findOneAndUpdate({ owner, phone }, { $set: { name: client.name.trim(), email: String(client.email || '').trim(), reminderConsent: true }, $setOnInsert: { owner, phone } }, { upsert: true, new: true, runValidators: true });
  const consent = true;
  const mode = reminderMode;
  const row = await Appointment.findOneAndUpdate({ _id: appointmentId, owner, holdToken, status: 'held', holdExpiresAt: { $gt: new Date() } }, {
    $set: { status: 'confirmed', client: person._id, purpose: configuredPurpose || requestedPurpose, notes: typeof notes === 'string' ? notes.trim() : '', actor, callId, reminderMode: mode, reminderConsent: consent, reminderAt: new Date(held.start.getTime() - settings.reminderHours * 3600_000), reminderState: 'none', confirmationAt: new Date(Date.now() + (settings.confirmationDelayMinutes || 5) * 60_000), confirmationState: 'none' },
    $push: { history: { at: new Date(), action: 'confirmed', actor } },
  }, { new: true }).populate('client');
  if (!row) throw new BookingError('hold_expired', 'The slot hold expired. Please choose a new time.', 409);
  return row;
}

export async function cancelAppointment({ owner, appointmentId, actor }) {
  const row = await Appointment.findOneAndUpdate({ _id: appointmentId, owner, status: 'confirmed' }, {
    $set: { status: 'cancelled', reminderMode: 'off' }, $push: { history: { at: new Date(), action: 'cancelled', actor } },
  }, { new: true });
  if (!row) throw new BookingError('not_found', 'Active appointment not found.', 404);
  return row;
}

export async function rescheduleAppointment({ owner, appointmentId, date, time, actor }) {
  const previous = await Appointment.findOne({ _id: appointmentId, owner, status: 'confirmed' }).lean();
  if (!previous) throw new BookingError('not_found', 'Active appointment not found.', 404);
  const held = await holdSlot({ owner, date, time, source: 'manual', actor });
  const nextSlot = await Appointment.findById(held.appointmentId).select('start').lean();
  const settings = await settingsFor(owner);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const cancelled = await Appointment.updateOne({ _id: appointmentId, owner, status: 'confirmed' }, { $set: { status: 'cancelled', reminderMode: 'off' }, $push: { history: { at: new Date(), action: 'rescheduled', actor } } }, { session });
      if (!cancelled.modifiedCount) throw new BookingError('conflict', 'Appointment changed. Refresh and try again.', 409);
      const booked = await Appointment.updateOne({ _id: held.appointmentId, owner, status: 'held', holdToken: held.holdToken, holdExpiresAt: { $gt: new Date() } }, {
        $set: { status: 'confirmed', client: previous.client, purpose: previous.purpose || '', notes: previous.notes || '', reminderMode: previous.reminderMode, reminderConsent: previous.reminderConsent, reminderAt: new Date(nextSlot.start.getTime() - settings.reminderHours * 3600_000), reminderState: 'none', callId: previous.callId, confirmationAt: new Date(Date.now() + (settings.confirmationDelayMinutes || 5) * 60_000), confirmationState: 'none' },
        $push: { history: { at: new Date(), action: 'confirmed_reschedule', actor } },
      }, { session });
      if (!booked.modifiedCount) throw new BookingError('hold_expired', 'The new slot hold expired.', 409);
    });
    return await Appointment.findById(held.appointmentId).populate('client');
  } catch (error) {
    await Appointment.updateOne({ _id: held.appointmentId, owner, status: 'held', holdToken: held.holdToken }, { $set: { status: 'cancelled' } });
    throw error;
  } finally { await session.endSession(); }
}
