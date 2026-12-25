import mongoose from 'mongoose';

const CHANNELS = ['voice', 'whatsapp', 'email'];

const operationGoalSchema = new mongoose.Schema({
  kind: { type: String, enum: ['document_collection', 'invoice_follow_up'], required: true },
  mode: { type: String, enum: ['single', 'group'], default: 'single' },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  clients: { type: [mongoose.Schema.Types.ObjectId], ref: 'CaClient', default: [] },
  service: { type: String, trim: true, maxlength: 80, default: '' },
  documentType: { type: String, trim: true, maxlength: 80, default: '' },
  documents: { type: [String], default: [] },
  allPendingDocs: { type: Boolean, default: false },
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', default: null },
  completionRule: { type: String, enum: ['received', 'verified', 'paid'], default: 'received' },
}, { _id: false });

const operationChannelSchema = new mongoose.Schema({
  kind: { type: String, enum: CHANNELS, required: true },
  voiceAgentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
  templateName: { type: String, trim: true, maxlength: 120, default: '' },
  templateLanguage: { type: String, trim: true, maxlength: 20, default: 'en' },
}, { _id: false });

const attemptCapsSchema = new mongoose.Schema({
  voice: { type: Number, min: 1, max: 20, default: 3 },
  whatsapp: { type: Number, min: 1, max: 20, default: 3 },
  email: { type: Number, min: 1, max: 20, default: 3 },
}, { _id: false });

const audienceSkipSchema = new mongoose.Schema({
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  name: { type: String, trim: true, maxlength: 160, default: '' },
  reason: { type: String, enum: ['nothing_pending', 'already_submitted', 'not_required', 'archived_or_missing'], required: true },
}, { _id: false });

const operationScheduleSchema = new mongoose.Schema({
  intervalMinutes: { type: Number, min: 15, max: 365 * 24 * 60, default: 3 * 24 * 60 },
  timezone: { type: String, trim: true, default: 'Asia/Kolkata' },
  businessStart: { type: String, trim: true, default: '10:00' },
  businessEnd: { type: String, trim: true, default: '19:00' },
  maxDurationDays: { type: Number, min: 1, max: 365, default: 90 },
  nextRunAt: { type: Date, default: null },
}, { _id: false });

const operationEscalationSchema = new mongoose.Schema({
  recipient: { type: String, enum: ['owner', 'assignee'], default: 'owner' },
  afterAttempts: { type: Number, min: 1, max: 20, default: 3 },
}, { _id: false });

const caOperationSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  name: { type: String, required: true, trim: true, maxlength: 160 },
  instruction: { type: String, trim: true, maxlength: 2000, default: '' },
  schemaVersion: { type: Number, default: 1, min: 1 },
  goal: { type: operationGoalSchema, required: true },
  channels: { type: [operationChannelSchema], required: true, validate: (value) => value.length > 0 && value.length <= 3 },
  schedule: { type: operationScheduleSchema, default: () => ({}) },
  attemptCaps: { type: attemptCapsSchema, default: () => ({}) },
  escalation: { type: operationEscalationSchema, default: () => ({}) },
  audienceSkipped: { type: [audienceSkipSchema], default: [] },
  status: { type: String, enum: ['ready', 'active', 'paused', 'stopped', 'failed'], default: 'ready', index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  activatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  activatedAt: { type: Date, default: null },
  pausedAt: { type: Date, default: null },
  stoppedAt: { type: Date, default: null },
  stopReason: { type: String, trim: true, maxlength: 240, default: '' },
}, { timestamps: true });

caOperationSchema.index({ owner: 1, status: 1, updatedAt: -1 });
caOperationSchema.index({ owner: 1, 'goal.client': 1, status: 1 });
caOperationSchema.index({ owner: 1, 'goal.clients': 1, status: 1 });
caOperationSchema.index({ owner: 1, branchId: 1, status: 1 });

export { CHANNELS };
export default mongoose.model('CaOperation', caOperationSchema);
