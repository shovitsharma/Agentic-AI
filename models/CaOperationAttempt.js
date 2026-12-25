import mongoose from 'mongoose';

const caOperationAttemptSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  operation: { type: mongoose.Schema.Types.ObjectId, ref: 'CaOperation', required: true, index: true },
  execution: { type: mongoose.Schema.Types.ObjectId, ref: 'CaOperationExecution', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  cycle: { type: Number, required: true, min: 0 },
  actionIndex: { type: Number, required: true, min: 0 },
  channel: { type: String, enum: ['voice', 'whatsapp', 'email'], required: true },
  idempotencyKey: { type: String, required: true, trim: true, maxlength: 240 },
  status: { type: String, enum: ['sending', 'sent', 'delivered', 'read', 'skipped', 'failed'], default: 'sending', index: true },
  attemptNumber: { type: Number, min: 1, default: 1 },
  providerReference: { type: String, trim: true, maxlength: 240, default: '' },
  reason: { type: String, trim: true, maxlength: 500, default: '' },
  error: { type: String, trim: true, maxlength: 500, default: '' },
  scheduledAt: { type: Date, default: Date.now },
  sentAt: { type: Date, default: null },
  deliveredAt: { type: Date, default: null },
  readAt: { type: Date, default: null },
}, { timestamps: true });

caOperationAttemptSchema.index({ owner: 1, idempotencyKey: 1 }, { unique: true });
caOperationAttemptSchema.index({ execution: 1, createdAt: -1 });
caOperationAttemptSchema.index({ providerReference: 1 }, { sparse: true });

export default mongoose.model('CaOperationAttempt', caOperationAttemptSchema);
