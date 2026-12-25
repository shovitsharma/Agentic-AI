import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', index: true },
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'ImpersonationSession' },
  action: { type: String, required: true },
  method: String,
  path: String,
  statusCode: Number,
  reason: String,
  ip: String,
  userAgent: String,
}, { timestamps: true });

export default mongoose.model('ImpersonationAudit', schema);
