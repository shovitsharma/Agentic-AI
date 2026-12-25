import Appointment from '../models/Appointment.js';
import User from '../models/User.js';
import BookingSettings from '../models/BookingSettings.js';
import Flow from '../models/Flow.js';
import { launchCall } from '../controllers/telephonyController.js';
import { windowCheck } from '../utils/dialGates.js';

export async function sendAppointmentReminder(row, manual = false) {
  try {
    const current = await Appointment.findById(row._id).select('status start reminderMode').lean();
    if (!current || current.status !== 'confirmed' || (!manual && current.reminderMode !== 'automated') || current.start <= new Date()) throw new Error('Appointment is no longer eligible for a reminder');
    const owner = await User.findById(row.owner).select('_id email').lean();
    await row.populate('client');
    if (!owner) throw new Error('Reminder account is missing');
    if (row.status !== 'confirmed' || row.start <= new Date()) throw new Error('Appointment is no longer upcoming');
    const window = await windowCheck({ owner: row.owner, timezone: row.timezone, callingWindow: { start: '09:00', end: '21:00' }, callingDays: [0, 1, 2, 3, 4, 5, 6] });
    if (!window.open) {
      if (!manual && window.opensAt && window.opensAt < row.start) {
        await Appointment.updateOne({ _id: row._id, status: 'confirmed', reminderState: 'dialing' }, { $set: { reminderState: 'none', reminderAt: window.opensAt } });
        return { deferred: true, until: window.opensAt };
      }
      throw new Error(window.reason || 'Outside permitted calling hours');
    }
    const settings = await BookingSettings.findOne({ owner: row.owner }).lean();
    if (!settings?.reminderAgentId) throw new Error('Reminder agent is not configured');
    const agent = await Flow.findOne({
      _id: settings.reminderAgentId, user_id: row.owner,
      production: { $ne: false }, paused: { $ne: true },
    }).select('_id outbound_mode').lean();
    if (!agent) throw new Error('The selected reminder employee is unavailable. Choose an active employee in Booking Settings.');
    if (!row.client?.phone) throw new Error('Client phone is missing');
    const data = await launchCall({
      user: owner, agent_id: settings.reminderAgentId, phone_number: row.client.phone,
      source: manual ? 'appointment_manual_reminder' : 'appointment_auto_reminder',
      dynamicData: {
        appointment_date: new Intl.DateTimeFormat('en-IN', { timeZone: row.timezone, dateStyle: 'full', timeStyle: 'short' }).format(row.start), appointment_timezone: row.timezone,
        appointment_client: row.client.name,
        appointment_purpose: row.purpose || 'appointment',
        appointment_reminder: 'This is a reminder call. Tell the client their appointment purpose and time. Do not book another appointment unless they ask.',
      },
    });
    const patch = manual ? { manualReminderState: 'sent' } : { reminderState: 'sent' };
    patch.reminderCallId = String(data?.room_name || data?.roomName || '');
    await Appointment.updateOne({ _id: row._id }, {
      $set: patch,
      $unset: { reminderError: 1 },
      $push: { history: { at: new Date(), action: manual ? 'manual_reminder_sent' : 'reminder_sent', actor: 'system' } },
    });
    return data;
  } catch (error) {
    await Appointment.updateOne({ _id: row._id, status: 'confirmed' }, { $set: manual ? { manualReminderState: 'failed', reminderError: error.message } : { reminderState: 'failed', reminderError: error.message } });
    throw error;
  }
}

export async function processAppointmentReminders() {
  const now = new Date();
  const stale = new Date(now.getTime() - 10 * 60_000);
  await Appointment.updateMany({ reminderState: 'dialing', reminderClaimedAt: { $lte: stale } }, { $set: { reminderState: 'review', reminderError: 'Call launch uncertain. Check call history before retrying.' } });
  await Appointment.updateMany({ manualReminderState: 'dialing', manualReminderAt: { $lte: stale } }, { $set: { manualReminderState: 'review', reminderError: 'Call launch uncertain. Check call history before retrying.' } });
  for (let i = 0; i < 20; i += 1) {
    const row = await Appointment.findOneAndUpdate({ status: 'confirmed', reminderMode: 'automated', reminderState: 'none', reminderAt: { $lte: now }, start: { $gt: now } }, { $set: { reminderState: 'dialing', reminderClaimedAt: now } }, { new: true, sort: { reminderAt: 1 } });
    if (!row) return;
    try { await sendAppointmentReminder(row); }
    catch (error) { console.error('[AppointmentReminder]', row._id, error.message); }
  }
}

export default function startAppointmentReminders() {
  setInterval(() => processAppointmentReminders().catch((error) => console.error('[AppointmentReminder]', error)), 60_000);
}
