import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, unique: true },
  timezone: { type: String, default: 'Asia/Kolkata' },
  open: { type: String, default: '09:00' },
  close: { type: String, default: '17:00' },
  slotMinutes: { type: Number, default: 30, enum: [15, 30, 60] },
  slotTimes: { type: [String], default: undefined },
  openDays: { type: [Number], default: [1, 2, 3, 4, 5, 6] },
  closedDates: { type: [String], default: [] },
  purposes: { type: [String], default: [] },
  reminderHours: { type: Number, default: 24, min: 1, max: 168 },
  reminderAgentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
  confirmationDelayMinutes: { type: Number, default: 5, min: 1, max: 120 },
  confirmationAgentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
}, { timestamps: true });

export default mongoose.model('BookingSettings', schema);
