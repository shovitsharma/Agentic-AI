import mongoose from 'mongoose';

const appointmentSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  resource: { type: String, required: true, default: 'default' },
  start: { type: Date, required: true },
  end: { type: Date, required: true },
  timezone: { type: String, required: true, default: 'Asia/Kolkata' },
  status: { type: String, enum: ['held', 'confirmed', 'cancelled', 'completed', 'no_show'], required: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client' },
  purpose: { type: String, trim: true, maxlength: 100, default: '' },
  notes: { type: String, trim: true, maxlength: 500, default: '' },
  source: { type: String, enum: ['ai', 'manual'], required: true },
  actor: { type: String, required: true },
  callId: { type: String, default: '' },
  holdToken: { type: String, select: false },
  holdExpiresAt: Date,
  requestKey: String,
  reminderMode: { type: String, enum: ['off', 'automated'], default: 'automated' },
  reminderConsent: { type: Boolean, default: true },
  reminderAt: Date,
  reminderState: { type: String, enum: ['none', 'queued', 'dialing', 'sent', 'failed', 'suppressed', 'review'], default: 'none' },
  reminderCallId: String,
  confirmationCallId: String,
  confirmationError: String,
  confirmationState: { type: String, enum: ['none', 'dialing', 'sent', 'failed', 'no_answer'], default: 'none' },
  confirmationAt: Date,
  confirmationClaimedAt: Date,
  reminderError: String,
  reminderClaimedAt: Date,
  manualReminderState: { type: String, enum: ['none', 'dialing', 'sent', 'failed', 'review'], default: 'none' },
  manualReminderAt: Date,
  history: [{ at: Date, action: String, actor: String }],
}, { timestamps: true });

appointmentSchema.index({ owner: 1, resource: 1, start: 1 }, {
  unique: true,
  partialFilterExpression: { status: { $in: ['held', 'confirmed'] } },
});
appointmentSchema.index({ owner: 1, start: 1 });
appointmentSchema.index({ status: 1, reminderMode: 1, reminderAt: 1 });
appointmentSchema.index({ status: 1, confirmationState: 1, confirmationAt: 1 });
appointmentSchema.index({ owner: 1, requestKey: 1 }, { unique: true, partialFilterExpression: { requestKey: { $type: 'string' } } });
export default mongoose.model('Appointment', appointmentSchema);
