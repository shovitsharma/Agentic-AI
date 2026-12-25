import mongoose from 'mongoose';

const caJobRunSchema = new mongoose.Schema({
  queue: { type: String, trim: true, default: 'caReminders' },
  jobId: { type: String, trim: true, required: true, index: true },
  type: { type: String, trim: true, default: 'scan' },
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  status: { type: String, enum: ['running', 'completed', 'failed'], default: 'running', index: true },
  attemptsMade: { type: Number, default: 0 },
  startedAt: { type: Date, default: Date.now },
  finishedAt: { type: Date, default: null },
  error: { type: String, trim: true, default: '' },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
}, { timestamps: true });

caJobRunSchema.index({ status: 1, createdAt: -1 });

export default mongoose.model('CaJobRun', caJobRunSchema);
