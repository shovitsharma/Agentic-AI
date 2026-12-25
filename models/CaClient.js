import mongoose from 'mongoose';

const documentStorageSchema = new mongoose.Schema({
  provider: { type: String, trim: true, default: 'cloudinary' },
  publicId: { type: String, trim: true, default: '' },
  resourceType: { type: String, trim: true, default: 'image' },
  format: { type: String, trim: true, default: '' },
  mimeType: { type: String, trim: true, default: '' },
  bytes: { type: Number, default: 0 },
  checksum: { type: String, trim: true, default: '' },
  originalName: { type: String, trim: true, default: '' },
  uploadedAt: { type: Date, default: null },
}, { _id: false });

const documentVersionSchema = new mongoose.Schema({
  version: { type: Number, default: 1 },
  storage: { type: documentStorageSchema, default: null },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  uploadedAt: { type: Date, default: Date.now },
  note: { type: String, trim: true, maxlength: 200, default: '' },
}, { _id: false });

const docVerificationSchema = new mongoose.Schema({
  status: {
    type: String,
    enum: ['matched', 'unexpected', 'needs_review', 'identity_mismatch', 'unrecognized', 'storage_failed'],
    default: 'needs_review',
  },
  expectedDocs: { type: [String], default: [] },
  confidence: { type: Number, default: 0, min: 0, max: 1 },
  extractedId: { type: String, trim: true, default: '' },
  idMatch: { type: Boolean, default: null },
  holderName: { type: String, trim: true, default: '' },
  nameMatch: { type: Boolean, default: null },
  reason: { type: String, trim: true, maxlength: 300, default: '' },
  model: { type: String, trim: true, default: '' },
  checkedAt: { type: Date, default: null },
}, { _id: false });

const receivedDocSchema = new mongoose.Schema({
  docType: { type: String, required: true, trim: true },
  mediaId: { type: String, trim: true, default: '' },
  filename: { type: String, trim: true, default: '' },
  cleanName: { type: String, trim: true, default: '' },
  extractedId: { type: String, trim: true, default: '' },
  status: { type: String, enum: ['received', 'verified', 'rejected'], default: 'received' },
  rejectionReason: { type: String, trim: true, maxlength: 300, default: '' },
  source: { type: String, enum: ['whatsapp', 'manual', 'portal'], default: 'whatsapp' },
  // Documents belong to an engagement (service + financial year). Legacy rows
  // created before engagements exist keep engagementId null.
  engagementId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaEngagement', default: null },
  financialYear: { type: String, trim: true, maxlength: 9, default: '' },
  version: { type: Number, default: 1, min: 1 },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  versions: { type: [documentVersionSchema], default: [] },
  storage: { type: documentStorageSchema, default: null },
  verification: { type: docVerificationSchema, default: null },
  receivedAt: { type: Date, default: Date.now },
}, { _id: true });

const logSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  actor: { type: String, trim: true, default: 'system' },
  type: { type: String, trim: true, default: 'update' },
  text: { type: String, trim: true, maxlength: 500, default: '' },
}, { _id: false });

const aiConversationSchema = new mongoose.Schema({
  at: { type: Date, default: Date.now },
  roomName: { type: String, trim: true, default: '' },
  purpose: { type: String, trim: true, default: '' },
  status: { type: String, trim: true, default: '' },
  transcript: { type: mongoose.Schema.Types.Mixed, default: null },
  summary: { type: String, trim: true, default: '' },
  recordingUrl: { type: String, trim: true, default: '' },
}, { _id: false });

const caClientSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, required: true, trim: true },
  email: { type: String, trim: true, lowercase: true, maxlength: 200, default: '' },
  serviceType: { type: String, trim: true, maxlength: 80, default: '' },
  stage: { type: String, trim: true, maxlength: 40, default: 'enquiry', index: true },
  assignedEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  notes: { type: String, trim: true, maxlength: 2000, default: '' },
  specData: { type: mongoose.Schema.Types.Mixed, default: {} },
  profile: {
    pan: { type: String, trim: true, uppercase: true, maxlength: 10, default: '' },
    gstin: { type: String, trim: true, uppercase: true, maxlength: 15, default: '' },
    cin: { type: String, trim: true, uppercase: true, maxlength: 21, default: '' },
    entityType: { type: String, trim: true, lowercase: true, maxlength: 20, default: '' },
    financialYear: { type: String, trim: true, maxlength: 9, default: '' },
    keySignatory: {
      name: { type: String, trim: true, maxlength: 80, default: '' },
      role: { type: String, trim: true, maxlength: 60, default: '' },
    },
    addresses: {
      type: [new mongoose.Schema({
        label: { type: String, trim: true, maxlength: 40, default: '' },
        line1: { type: String, trim: true, maxlength: 160, default: '' },
        line2: { type: String, trim: true, maxlength: 160, default: '' },
        city: { type: String, trim: true, maxlength: 80, default: '' },
        state: { type: String, trim: true, maxlength: 80, default: '' },
        pincode: { type: String, trim: true, maxlength: 12, default: '' },
      }, { _id: false })],
      default: [],
    },
    contacts: {
      type: [new mongoose.Schema({
        name: { type: String, trim: true, maxlength: 80, default: '' },
        phone: { type: String, trim: true, maxlength: 20, default: '' },
        email: { type: String, trim: true, lowercase: true, maxlength: 160, default: '' },
        role: { type: String, trim: true, maxlength: 60, default: '' },
      }, { _id: false })],
      default: [],
    },
  },
  // Services are a denormalised union of this client's active engagements so
  // list filters stay a single query.
  services: { type: [String], default: [], index: true },
  // Per-service custom or resolved prices in paise for this client.
  servicePrices: { type: Map, of: Number, default: {} },
  requiredDocs: { type: [String], default: [] },
  receivedDocs: { type: [receivedDocSchema], default: [] },
  reminderConfig: {
    active: { type: Boolean, default: true },
    frequencyHours: { type: Number, default: 24, min: 1, max: 720 },
    lastRemindedAt: { type: Date, default: null },
    channel: { type: String, enum: ['whatsapp', 'voice', 'both'], default: 'both' },
  },
  templateOverrides: {
    docReminder: { name: { type: String, trim: true, default: '' }, language: { type: String, trim: true, default: '' } },
    docConfirmation: { name: { type: String, trim: true, default: '' }, language: { type: String, trim: true, default: '' } },
    activityUpdate: { name: { type: String, trim: true, default: '' }, language: { type: String, trim: true, default: '' } },
  },
  // Per-client WhatsApp permission. Automated messages only go out when this
  // is opted_in; anything else (including never recorded) is treated as no.
  whatsappConsent: {
    status: { type: String, enum: ['unknown', 'opted_in', 'opted_out'], default: 'unknown' },
    at: { type: Date, default: null },
    source: { type: String, default: 'manual', maxlength: 40 },
    note: { type: String, default: '', maxlength: 200 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  },
  dataConsent: {
    status: { type: String, enum: ['unknown', 'consented', 'withdrawn'], default: 'unknown' },
    at: { type: Date, default: null },
    source: { type: String, default: 'manual', maxlength: 40 },
    note: { type: String, default: '', maxlength: 300 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  },
  pendingCall: {
    roomName: { type: String, trim: true, default: '' },
    purpose: { type: String, trim: true, default: '' },
    startedAt: { type: Date, default: null },
    syncedAt: { type: Date, default: null },
  },
  logs: { type: [logSchema], default: [] },
  aiConversations: { type: [aiConversationSchema], default: [] },
  archivedAt: { type: Date, default: null, index: true },
  archivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

caClientSchema.index({ owner: 1, phone: 1 }, { unique: true });
caClientSchema.index({ owner: 1, stage: 1, updatedAt: -1 });
caClientSchema.index({ owner: 1, branchId: 1, archivedAt: 1, updatedAt: -1 });
caClientSchema.index({ owner: 1, 'reminderConfig.active': 1, 'reminderConfig.lastRemindedAt': 1 });

export default mongoose.model('CaClient', caClientSchema);
