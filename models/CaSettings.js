import mongoose from 'mongoose';
import { CA_DEFAULT_STAGES, CA_DEFAULT_SERVICE_TYPES, CA_DEFAULT_TEMPLATES } from '../services/caCore.js';

const stageSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true },
  label: { type: String, required: true, trim: true },
  order: { type: Number, default: 0 },
  color: { type: String, trim: true, default: 'slate' },
}, { _id: false });

const serviceTypeSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true },
  requiredDocs: { type: [String], default: [] },
  // Price for this service in paise (₹1 = 100 paise). Null means no default price set.
  pricePaise: { type: Number, min: 0, max: 100_000_000, default: null },
  // Whether this is a one-time fee or a recurring retainer.
  billingType: { type: String, enum: ['one_time', 'recurring'], default: 'one_time' },
  // Checklist steps copied onto new tasks for this service.
  taskSteps: { type: [String], default: [] },
}, { _id: false });

const customDocSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true },
  label: { type: String, required: true, trim: true },
}, { _id: false });

const templateSchema = new mongoose.Schema({
  name: { type: String, trim: true, default: '' },
  language: { type: String, trim: true, default: 'en' },
}, { _id: false });

const operationDefaultsSchema = new mongoose.Schema({
  preferredChannels: { type: [String], enum: ['voice', 'whatsapp', 'email'], default: ['voice', 'whatsapp'] },
  minIntervalMinutes: { type: Number, min: 15, max: 365 * 24 * 60, default: 3 * 24 * 60 },
  maxDurationDays: { type: Number, min: 1, max: 365, default: 90 },
  maxAttempts: {
    voice: { type: Number, min: 1, max: 20, default: 3 },
    whatsapp: { type: Number, min: 1, max: 20, default: 3 },
    email: { type: Number, min: 1, max: 20, default: 3 },
  },
  completionRule: { type: String, enum: ['received', 'verified', 'paid'], default: 'received' },
  escalationAfterAttempts: { type: Number, min: 1, max: 20, default: 3 },
}, { _id: false });

const paymentQrCodeSchema = new mongoose.Schema({
  url: { type: String, trim: true, default: '' },
  upiId: { type: String, trim: true, default: '' },
  accountName: { type: String, trim: true, default: '' },
  accountNumber: { type: String, trim: true, default: '' },
  ifsc: { type: String, trim: true, default: '' },
}, { _id: false });

const caSettingsSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, unique: true },
  timezone: { type: String, default: 'Asia/Kolkata' },
  businessStart: { type: String, default: '10:00' },
  businessEnd: { type: String, default: '19:00' },
  frequencyHours: { type: Number, default: 24, min: 1, max: 720 },
  // Days past due before an overdue task or deadline is escalated.
  escalationAfterDays: { type: Number, default: 3, min: 0, max: 90 },
  privacyNotice: { type: String, trim: true, maxlength: 4000, default: '' },
  privacyContactEmail: { type: String, trim: true, lowercase: true, maxlength: 200, default: '' },
  retentionDays: { type: Number, min: 30, max: 3650, default: 365 },
  channel: { type: String, enum: ['whatsapp', 'voice', 'both'], default: 'both' },
  voiceAgentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
  automationPaused: { type: Boolean, default: false },
  operationDefaults: { type: operationDefaultsSchema, default: () => ({}) },
  stages: { type: [stageSchema], default: () => CA_DEFAULT_STAGES.map((stage) => ({ ...stage })) },
  serviceTypes: { type: [serviceTypeSchema], default: () => CA_DEFAULT_SERVICE_TYPES.map((item) => ({ name: item.name, requiredDocs: [...item.requiredDocs] })) },
  customDocTypes: { type: [customDocSchema], default: [] },
  paymentQrCode: { type: paymentQrCodeSchema, default: () => ({}) },
  templates: {
    docReminder: { type: templateSchema, default: () => ({ ...CA_DEFAULT_TEMPLATES.docReminder }) },
    docConfirmation: { type: templateSchema, default: () => ({ ...CA_DEFAULT_TEMPLATES.docConfirmation }) },
    activityUpdate: { type: templateSchema, default: () => ({ ...CA_DEFAULT_TEMPLATES.activityUpdate }) },
    payment: { type: templateSchema, default: () => ({ ...CA_DEFAULT_TEMPLATES.payment }) },
    deadlineAlert: { type: templateSchema, default: () => ({ ...CA_DEFAULT_TEMPLATES.deadlineAlert }) },
  },
}, { timestamps: true });

export default mongoose.model('CaSettings', caSettingsSchema);
