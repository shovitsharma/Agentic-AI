import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  endpointHash: { type: String, required: true },
  endpointEncrypted: { type: String, required: true },
  p256dhEncrypted: { type: String, required: true },
  authEncrypted: { type: String, required: true },
  userAgent: { type: String, trim: true, maxlength: 300, default: '' },
  lastUsedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ owner: 1, recipient: 1, endpointHash: 1 }, { unique: true });
export default mongoose.model('CaPushSubscription', schema);
