import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  tokenHash: { type: String, required: true, unique: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  loginHash: { type: String, required: true },
  reason: { type: String, default: '', maxlength: 500 },
  reauthenticatedAt: { type: Date, required: true },
  lastSeenAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  revokedAt: { type: Date, default: null },
}, { timestamps: true });

export default mongoose.model('ImpersonationSession', schema);
