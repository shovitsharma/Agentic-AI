import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  type: { type: String, required: true },
  channel: { type: String, enum: ['email'], required: true },
  dedupeKey: { type: String, required: true, trim: true, maxlength: 160 },
  status: { type: String, enum: ['sending', 'sent', 'failed'], default: 'sending' },
  error: { type: String, default: '' },
}, { timestamps: true });

schema.index({ owner: 1, recipient: 1, dedupeKey: 1, channel: 1 }, { unique: true });

export default mongoose.model('CaNotificationDelivery', schema);
