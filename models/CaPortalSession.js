import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  tokenHash: { type: String, required: true, unique: true, select: false },
  type: { type: String, enum: ['magic_link', 'session'], required: true, index: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date, default: null, index: true },
  lastSeenAt: { type: Date, default: null },
  requestIp: { type: String, trim: true, maxlength: 80, default: '' },
  userAgent: { type: String, trim: true, maxlength: 300, default: '' },
}, { timestamps: true });

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
schema.index({ owner: 1, client: 1, type: 1, revokedAt: 1, expiresAt: 1 });
export default mongoose.model('CaPortalSession', schema);
