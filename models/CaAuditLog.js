import mongoose from 'mongoose';

const caAuditLogSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  actorName: { type: String, trim: true, maxlength: 120, default: 'system' },
  action: { type: String, trim: true, maxlength: 60, required: true },
  entity: { type: String, trim: true, maxlength: 40, default: '' },
  entityId: { type: String, trim: true, maxlength: 80, default: '' },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  ip: { type: String, trim: true, maxlength: 80, default: '' },
  userAgent: { type: String, trim: true, maxlength: 300, default: '' },
  at: { type: Date, default: Date.now },
}, { timestamps: true });

caAuditLogSchema.index({ owner: 1, createdAt: -1 });
caAuditLogSchema.index({ owner: 1, action: 1, createdAt: -1 });
caAuditLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 365 * 24 * 60 * 60 });

export default mongoose.model('CaAuditLog', caAuditLogSchema);
