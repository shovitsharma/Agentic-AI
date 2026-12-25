import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  whatsappPhoneNumberId: { type: String, trim: true, default: '' },
  name: { type: String, required: true, trim: true },
  type: { type: String, enum: ['Marketing', 'Transactional'], default: 'Marketing' },
  message_type: { type: String, enum: ['text', 'template'], default: 'template' },
  message: { type: String, default: '' },
  mediaId: { type: String, default: '' },
  mediaType: { type: String, enum: ['', 'image', 'video', 'audio', 'document'], default: '' },
  mediaCaption: { type: String, default: '' },
  templateName: { type: String, default: '' },
  languageCode: { type: String, default: 'en_US' },
  components: { type: mongoose.Schema.Types.Mixed, default: [] },
  contactLists: [{ type: mongoose.Schema.Types.ObjectId, ref: 'WhatsAppGroup' }],
  contactIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'WhatsAppContact' }],
  segmentFilters: { type: mongoose.Schema.Types.Mixed, default: {} },
  retryConfig: { type: mongoose.Schema.Types.Mixed, default: {} },
  retryConfiguration: { type: mongoose.Schema.Types.Mixed, default: {} },
  tagActions: { type: mongoose.Schema.Types.Mixed, default: {} },
  distribution: { type: mongoose.Schema.Types.Mixed, default: {} },
  distributionType: { type: String, enum: ['manual', 'auto'], default: 'auto' },
  agents: { type: mongoose.Schema.Types.Mixed, default: [] },
  autoReply: { type: mongoose.Schema.Types.Mixed, default: {} },
  status: { type: String, enum: ['Draft', 'Scheduled', 'Queued', 'Processing', 'Paused', 'Completed', 'Failed'], default: 'Draft' },
  runToken: { type: String, trim: true, default: '' },
  idempotencyKey: { type: String, trim: true, default: null, select: false },
  scheduledAt: { type: Date, default: null },
  stats: {
    total: { type: Number, default: 0, min: 0 },
    sent: { type: Number, default: 0, min: 0 },
    delivered: { type: Number, default: 0, min: 0 },
    read: { type: Number, default: 0, min: 0 },
    failed: { type: Number, default: 0, min: 0 },
    replies: { type: Number, default: 0, min: 0 },
    unsubscribed: { type: Number, default: 0, min: 0 },
  },
  statsRevision: { type: Number, default: 0, min: 0 },
  lastError: { type: String, default: '' },
  lastErrorCode: { type: String, default: '' },
  lastErrorAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  isDeleted: { type: Boolean, default: false, index: true },
}, { timestamps: true, minimize: false });

schema.index({ workspaceId: 1, createdAt: -1 });
schema.index({ workspaceId: 1, status: 1, isDeleted: 1 });
schema.index({ workspaceId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } });

export default mongoose.model('WhatsAppCampaign', schema);
