import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  channel: { type: String, enum: ['data_processing', 'whatsapp'], required: true },
  status: { type: String, enum: ['unknown', 'consented', 'withdrawn', 'opted_in', 'opted_out'], required: true },
  source: { type: String, trim: true, maxlength: 40, default: 'manual' },
  note: { type: String, trim: true, maxlength: 300, default: '' },
  recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  recordedAt: { type: Date, default: Date.now, index: true },
}, { timestamps: true });

schema.index({ owner: 1, client: 1, channel: 1, recordedAt: -1 });
export default mongoose.model('CaConsentRecord', schema);
