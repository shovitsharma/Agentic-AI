import mongoose from 'mongoose';

const clientSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, required: true },
  email: { type: String, trim: true, lowercase: true, maxlength: 200, default: '' },
  notes: { type: String, maxlength: 2000, default: '' },
  reminderConsent: { type: Boolean, default: true },
}, { timestamps: true });

clientSchema.index({ owner: 1, phone: 1 }, { unique: true });
export default mongoose.model('Client', clientSchema);
