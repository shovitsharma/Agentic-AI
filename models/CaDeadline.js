import mongoose from 'mongoose';
import { DEADLINE_STATUSES } from '../services/caCompliance.js';

const caDeadlineSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  engagement: { type: mongoose.Schema.Types.ObjectId, ref: 'CaEngagement', default: null },
  rule: { type: mongoose.Schema.Types.ObjectId, ref: 'CaComplianceRule', default: null, index: true },
  ruleName: { type: String, required: true, trim: true, maxlength: 120 },
  service: { type: String, required: true, trim: true, maxlength: 80 },
  frequency: { type: String, default: 'monthly' },
  financialYear: { type: String, required: true, trim: true, maxlength: 9 },
  periodKey: { type: String, required: true, trim: true, maxlength: 40 },
  periodLabel: { type: String, default: '', maxlength: 40 },
  dueAt: { type: Date, required: true, index: true },
  status: { type: String, enum: DEADLINE_STATUSES, default: 'upcoming', index: true },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null, index: true },
  taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaTask', default: null, index: true },
  taskCreated10dAt: { type: Date, default: null },
  completedAt: { type: Date, default: null },
  escalatedAt: { type: Date, default: null },
  remindedAt: { type: Date, default: null },
  clientRemindedAt: { type: Date, default: null },
  notes: { type: String, default: '', maxlength: 500 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

// One deadline per client, rule and reporting period: regenerating a year
// can only ever fill in what is missing.
caDeadlineSchema.index({ owner: 1, client: 1, rule: 1, periodKey: 1 }, { unique: true });
caDeadlineSchema.index({ owner: 1, dueAt: 1 });
caDeadlineSchema.index({ owner: 1, financialYear: 1, status: 1 });
caDeadlineSchema.index({ owner: 1, assignedTo: 1, status: 1 });

export default mongoose.model('CaDeadline', caDeadlineSchema);
