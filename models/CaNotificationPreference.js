import mongoose from 'mongoose';

const eventSchema = new mongoose.Schema({
  type: { type: String, required: true, trim: true },
  inApp: { type: Boolean, default: true },
  email: { type: Boolean, default: false },
  push: { type: Boolean, default: false },
}, { _id: false });

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  events: { type: [eventSchema], default: [] },
}, { timestamps: true });

schema.index({ owner: 1, recipient: 1 }, { unique: true });

export default mongoose.model('CaNotificationPreference', schema);
