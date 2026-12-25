import Appointment from '../models/Appointment.js';
import User from '../models/User.js';
import BookingSettings from '../models/BookingSettings.js';
import { launchCall } from '../controllers/telephonyController.js';
import { windowCheck } from '../utils/dialGates.js';

export async function sendConfirmationCall(row) {
  try {
    const current = await Appointment.findById(row._id).select('status confirmationState').lean();
    if (!current || current.status !== 'confirmed' || current.confirmationState !== 'dialing') throw new Error('Appointment is no longer eligible for a confirmation call');
    const owner = await User.findById(row.owner).select('_id email').lean();
    await row.populate('client');
    if (!owner) throw new Error('Confirmation account is missing');
    if (!row.client?.phone) throw new Error('Client phone is missing');
    const window = await windowCheck({ owner: row.owner, timezone: row.timezone, callingWindow: { start: '06:00', end: '22:00' }, callingDays: [0, 1, 2, 3, 4, 5, 6] });
    if (!window.open) throw new Error(window.reason || 'Outside permitted calling hours');
    const settings = await BookingSettings.findOne({ owner: row.owner }).lean();
    if (!settings?.confirmationAgentId) throw new Error('Confirmation agent is not configured');
    const data = await launchCall({
      user: owner, agent_id: settings.confirmationAgentId, phone_number: row.client.phone,
      source: 'appointment_confirmation',
      dynamicData: {
        appointment_date: new Intl.DateTimeFormat('en-IN', { timeZone: row.timezone, dateStyle: 'full', timeStyle: 'short' }).format(row.start), appointment_timezone: row.timezone,
        appointment_client: row.client.name,
        appointment_purpose: row.purpose || 'appointment',
      },
    });
    await Appointment.updateOne({ _id: row._id }, { $set: { confirmationState: 'sent', confirmationCallId: String(data?.room_name || data?.roomName || '') }, $push: { history: { at: new Date(), action: 'confirmation_sent', actor: 'system' } } });
    return data;
  } catch (error) {
    await Appointment.updateOne({ _id: row._id, status: 'confirmed' }, { $set: { confirmationState: 'failed', confirmationError: error.message } });
    throw error;
  }
}

export async function processConfirmationCalls() {
  const now = new Date();
  const stale = new Date(now.getTime() - 10 * 60_000);
  await Appointment.updateMany({ confirmationState: 'dialing', confirmationClaimedAt: { $lte: stale } }, { $set: { confirmationState: 'review', confirmationError: 'Call launch uncertain. Check call history before retrying.' } });
  for (let i = 0; i < 20; i += 1) {
    const row = await Appointment.findOneAndUpdate({ status: 'confirmed', confirmationState: 'none', confirmationAt: { $lte: now } }, { $set: { confirmationState: 'dialing', confirmationClaimedAt: now } }, { new: true, sort: { confirmationAt: 1 } });
    if (!row) return;
    try { await sendConfirmationCall(row); }
    catch (error) { console.error('[ConfirmationCall]', row._id, error.message); }
  }
}

export default function startConfirmationCalls() {
  setInterval(() => processConfirmationCalls().catch((error) => console.error('[ConfirmationCall]', error)), 60_000);
}
