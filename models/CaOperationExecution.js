import mongoose from 'mongoose';

const countersSchema = new mongoose.Schema({
  voice: { type: Number, min: 0, default: 0 },
  whatsapp: { type: Number, min: 0, default: 0 },
  email: { type: Number, min: 0, default: 0 },
}, { _id: false });

const channelFailuresSchema = new mongoose.Schema({
  voice: { type: Number, min: 0, default: 0 },
  whatsapp: { type: Number, min: 0, default: 0 },
  email: { type: Number, min: 0, default: 0 },
}, { _id: false });

const caOperationExecutionSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  operation: { type: mongoose.Schema.Types.ObjectId, ref: 'CaOperation', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  // Snapshot of the documents this client still owes when the operation was
  // activated. Empty for single-document and invoice operations.
  documents: { type: [String], default: [] },
  status: { type: String, enum: ['ready', 'active', 'waiting', 'completed', 'needs_input', 'paused', 'blocked', 'disputed', 'exhausted', 'cancelled', 'failed'], default: 'ready', index: true },
  nextActionIndex: { type: Number, min: 0, default: 0 },
  cycle: { type: Number, min: 0, default: 0 },
  nextEligibleAt: { type: Date, default: null, index: true },
  slotOffsetMs: { type: Number, min: 0, default: 0 },
  processingUntil: { type: Date, default: null, index: true },
  counters: { type: countersSchema, default: () => ({}) },
  channelFailures: { type: channelFailuresSchema, default: () => ({}) },
  lastEvent: { type: String, trim: true, maxlength: 80, default: '' },
  lastEventAt: { type: Date, default: null },
  lastError: { type: String, trim: true, maxlength: 500, default: '' },
  stopReason: { type: String, trim: true, maxlength: 240, default: '' },
  rejectionReason: { type: String, trim: true, maxlength: 300, default: '' },
  completionEvidence: { type: mongoose.Schema.Types.Mixed, default: null },
  startedAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
}, { timestamps: true });

caOperationExecutionSchema.index({ operation: 1, client: 1 }, { unique: true });
caOperationExecutionSchema.index({ owner: 1, status: 1, nextEligibleAt: 1 });
caOperationExecutionSchema.index({ owner: 1, client: 1, status: 1 });

export default mongoose.model('CaOperationExecution', caOperationExecutionSchema);
