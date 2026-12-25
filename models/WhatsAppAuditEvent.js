import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: false, default: null, index: true },
  action: { type: String, required: true, trim: true, maxlength: 120 },
  method: { type: String, required: true, trim: true, maxlength: 10 },
  path: { type: String, required: true, trim: true, maxlength: 240 },
  statusCode: { type: Number, required: true, min: 100, max: 599 },
  ip: { type: String, trim: true, maxlength: 128, default: '' },
  userAgent: { type: String, trim: true, maxlength: 500, default: '' },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true, minimize: false });

schema.index({ workspaceId: 1, createdAt: -1 });
schema.index({ workspaceId: 1, action: 1, createdAt: -1 });

export default mongoose.model('WhatsAppAuditEvent', schema);
