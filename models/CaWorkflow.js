import mongoose from 'mongoose';
import { WORKFLOW_ACTIONS, WORKFLOW_RECIPIENTS, WORKFLOW_TRIGGERS, MAX_EVERY_MINUTES, MIN_EVERY_MINUTES } from '../services/caWorkflows.js';

const workflowConditionSchema = new mongoose.Schema({
  stages: { type: [String], default: [] },
  services: { type: [String], default: [] },
  minPendingDocs: { type: Number, default: 1, min: 0, max: 100 },
}, { _id: false });

const workflowActionSchema = new mongoose.Schema({
  type: { type: String, enum: [...WORKFLOW_ACTIONS, 'notify'], default: 'notify_staff' },
  recipient: { type: String, enum: WORKFLOW_RECIPIENTS, default: 'owner' },
  message: { type: String, trim: true, maxlength: 200, default: '' },
  title: { type: String, trim: true, maxlength: 160, default: '' },
  dueInHours: { type: Number, default: 24, min: 1, max: 720 },
}, { _id: false });

const workflowScheduleSchema = new mongoose.Schema({
  everyMinutes: { type: Number, default: 24 * 60, min: MIN_EVERY_MINUTES, max: MAX_EVERY_MINUTES },
  nextRunAt: { type: Date, default: null },
  lastRunAt: { type: Date, default: null },
}, { _id: false });

const caWorkflowSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  trigger: { type: String, enum: WORKFLOW_TRIGGERS, default: 'document.missing', index: true },
  conditions: { type: workflowConditionSchema, default: () => ({}) },
  actions: { type: [workflowActionSchema], default: [] },
  schedule: { type: workflowScheduleSchema, default: () => ({}) },
  enabled: { type: Boolean, default: true, index: true },
  archivedAt: { type: Date, default: null, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

caWorkflowSchema.index({ owner: 1, enabled: 1, 'schedule.nextRunAt': 1 });
caWorkflowSchema.index({ owner: 1, trigger: 1, archivedAt: 1 });

export default mongoose.model('CaWorkflow', caWorkflowSchema);
