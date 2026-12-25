import mongoose from 'mongoose';

const caWorkflowRunSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  workflow: { type: mongoose.Schema.Types.ObjectId, ref: 'CaWorkflow', required: true, index: true },
  trigger: { type: String, trim: true, maxlength: 40, default: 'document.missing' },
  jobId: { type: String, trim: true, required: true, index: true },
  source: { type: String, enum: ['schedule', 'manual'], default: 'schedule' },
  slot: { type: Number, default: null },
  retryOf: { type: mongoose.Schema.Types.ObjectId, ref: 'CaWorkflowRun', default: null },
  status: { type: String, enum: ['running', 'completed', 'failed'], default: 'running', index: true },
  attempts: { type: Number, default: 1, min: 1 },
  lastError: { type: String, trim: true, maxlength: 1000, default: '' },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  startedAt: { type: Date, default: Date.now },
  lastAttemptAt: { type: Date, default: Date.now },
  finishedAt: { type: Date, default: null },
}, { timestamps: true });

caWorkflowRunSchema.index({ owner: 1, workflow: 1, createdAt: -1 });
caWorkflowRunSchema.index({ workflow: 1, status: 1 });

export default mongoose.model('CaWorkflowRun', caWorkflowRunSchema);
