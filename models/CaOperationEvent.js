import mongoose from 'mongoose';

const caOperationEventSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  operation: { type: mongoose.Schema.Types.ObjectId, ref: 'CaOperation', default: null, index: true },
  execution: { type: mongoose.Schema.Types.ObjectId, ref: 'CaOperationExecution', default: null, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null, index: true },
  eventKey: { type: String, required: true, trim: true, maxlength: 240 },
  type: { type: String, required: true, trim: true, maxlength: 80 },
  source: { type: String, enum: ['system', 'staff', 'client', 'provider', 'webhook'], default: 'system' },
  payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  occurredAt: { type: Date, default: Date.now },
  processedAt: { type: Date, default: null },
  result: { type: String, trim: true, maxlength: 240, default: '' },
}, { timestamps: true });

caOperationEventSchema.index({ owner: 1, eventKey: 1 }, { unique: true });
caOperationEventSchema.index({ owner: 1, client: 1, createdAt: -1 });
caOperationEventSchema.index({ operation: 1, createdAt: -1 });

export default mongoose.model('CaOperationEvent', caOperationEventSchema);
