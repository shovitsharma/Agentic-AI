import mongoose from 'mongoose';
import { COMPLIANCE_DUE_BASES, COMPLIANCE_FREQUENCIES } from '../services/caCompliance.js';

const dueDateRuleSchema = new mongoose.Schema({
  basis: { type: String, enum: COMPLIANCE_DUE_BASES, default: 'days_after_period_end' },
  day: { type: Number, default: null, min: 1, max: 31 },
  month: { type: Number, default: null, min: 1, max: 12 },
  monthsAfterPeriod: { type: Number, default: 1, min: 1, max: 6 },
  offsetDays: { type: Number, default: 0, min: -365, max: 730 },
}, { _id: false });

const ruleVersionSchema = new mongoose.Schema({
  version: { type: Number, default: 1 },
  name: { type: String, default: '' },
  service: { type: String, default: '' },
  frequency: { type: String, enum: COMPLIANCE_FREQUENCIES, default: 'monthly' },
  dueDateRule: { type: dueDateRuleSchema, default: () => ({}) },
  effectiveFrom: { type: Date, default: null },
  effectiveTo: { type: Date, default: null },
  sourceNote: { type: String, default: '' },
  changedAt: { type: Date, default: Date.now },
  changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { _id: false });

const caComplianceRuleSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  service: { type: String, required: true, trim: true, maxlength: 80 },
  frequency: { type: String, enum: COMPLIANCE_FREQUENCIES, default: 'monthly' },
  dueDateRule: { type: dueDateRuleSchema, default: () => ({}) },
  effectiveFrom: { type: Date, default: null },
  effectiveTo: { type: Date, default: null },
  sourceNote: { type: String, default: '', maxlength: 400 },
  active: { type: Boolean, default: false, index: true },
  seeded: { type: Boolean, default: false },
  version: { type: Number, default: 1, min: 1 },
  versions: { type: [ruleVersionSchema], default: [] },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

caComplianceRuleSchema.index({ owner: 1, active: 1, service: 1 });
caComplianceRuleSchema.index({ owner: 1, name: 1, active: 1 });

export default mongoose.model('CaComplianceRule', caComplianceRuleSchema);
