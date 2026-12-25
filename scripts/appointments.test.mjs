import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import Appointment from '../models/Appointment.js';
import Client from '../models/Client.js';
import BookingSettings from '../models/BookingSettings.js';
import { BookingError, readSlots, holdSlot, confirmSlot, rescheduleAppointment } from '../services/appointments.js';

dayjs.extend(utc);
dayjs.extend(timezone);

test('AI and receptionist share one slot without double booking', async () => {
  const uri = process.env.APPOINTMENT_TEST_MONGO_URI;
  assert.ok(uri?.includes('appointment_test_'), 'Use a dedicated appointment_test_ database');
  await mongoose.connect(uri);
  try {
    await Promise.all([Appointment.init(), Client.init()]);
    const owner = new mongoose.Types.ObjectId();
    await BookingSettings.create({ owner, openDays: [0, 1, 2, 3, 4, 5, 6], purposes: ['Consultation', 'Site visit'] });
    const date = dayjs().tz('Asia/Kolkata').add(2, 'day').format('YYYY-MM-DD');
    const request = { owner, date, time: '10:00', actor: 'test', source: 'manual' };
    const attempts = await Promise.allSettled([holdSlot(request), holdSlot({ ...request, source: 'ai' })]);
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1, attempts.map((a) => a.status === 'rejected' ? a.reason?.message : 'held').join('; '));
    assert.equal(attempts.filter((a) => a.status === 'rejected' && a.reason instanceof BookingError && a.reason.status === 409).length, 1);
    const hold = attempts.find((a) => a.status === 'fulfilled').value;
    const visible = await readSlots(owner, date);
    assert.deepEqual(visible.purposes, ['Consultation', 'Site visit']);
    assert.equal(visible.slots.find((s) => s.time === '10:00').available, false);
    await assert.rejects(() => confirmSlot({ owner, appointmentId: hold.appointmentId, holdToken: hold.holdToken, client: { name: 'Test Client', phone: '9876543210' }, purpose: 'Something else', actor: 'test' }), (error) => error instanceof BookingError && error.code === 'invalid_purpose');
    await assert.rejects(() => confirmSlot({ owner, appointmentId: hold.appointmentId, holdToken: hold.holdToken, client: { name: 'Test Client', phone: '9876543210' }, actor: 'test' }), (error) => error instanceof BookingError && error.code === 'invalid_purpose');
    await assert.rejects(() => confirmSlot({ owner, appointmentId: hold.appointmentId, holdToken: hold.holdToken, client: { name: 'Test Client', phone: '9876543210' }, purpose: 'Consultation', notes: 'x'.repeat(501), actor: 'test' }), (error) => error instanceof BookingError && error.code === 'invalid_notes');
    const confirmed = await confirmSlot({ owner, appointmentId: hold.appointmentId, holdToken: hold.holdToken, client: { name: 'Test Client', phone: '9876543210', reminderConsent: true }, purpose: 'Consultation', notes: 'First meeting', actor: 'test', reminderMode: 'automated' });
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.purpose, 'Consultation');
    assert.equal(confirmed.notes, 'First meeting');
    assert.equal(confirmed.reminderConsent, true);
    assert.equal((await Client.findById(confirmed.client._id)).name, 'Test Client');
    assert.equal((await confirmSlot({ owner, appointmentId: hold.appointmentId, holdToken: hold.holdToken, client: { name: 'Test Client', phone: '9876543210' }, actor: 'test' }))._id.toString(), confirmed._id.toString());
    await assert.rejects(() => holdSlot(request), (error) => error instanceof BookingError && error.status === 409);
    const moved = await rescheduleAppointment({ owner, appointmentId: confirmed._id, date, time: '10:30', actor: 'test' });
    assert.equal(moved.status, 'confirmed');
    assert.equal(moved.purpose, 'Consultation');
    assert.equal(moved.notes, 'First meeting');
    assert.equal((await Appointment.findById(confirmed._id)).status, 'cancelled');
    const otherOwner = new mongoose.Types.ObjectId();
    await BookingSettings.create({ owner: otherOwner, openDays: [0, 1, 2, 3, 4, 5, 6] });
    assert.equal((await holdSlot({ ...request, owner: otherOwner })).appointmentId != null, true);
    const expiring = await holdSlot({ ...request, time: '11:00' });
    await Appointment.updateOne({ _id: expiring.appointmentId }, { $set: { holdExpiresAt: new Date(Date.now() - 1000) } });
    const replacement = await holdSlot({ ...request, time: '11:00' });
    assert.equal(replacement.appointmentId.toString(), expiring.appointmentId.toString());
    assert.notEqual(replacement.holdToken, expiring.holdToken);
    await BookingSettings.updateOne({ owner }, { $set: { slotTimes: ['10:30'] } });
    assert.equal((await readSlots(owner, date)).slots.some((slot) => slot.time === '11:00'), true);
    assert.equal((await holdSlot({ ...request, time: '12:00' })).appointmentId != null, true);
    await BookingSettings.updateOne({ owner }, { $set: { closedDates: [date] } });
    assert.equal((await readSlots(owner, date)).slots.length, 0);
    await assert.rejects(() => holdSlot({ ...request, time: '12:00' }), (error) => error instanceof BookingError && error.code === 'closed');
  } finally {
    await mongoose.disconnect();
  }
});
