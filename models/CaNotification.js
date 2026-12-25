import mongoose from 'mongoose';

const caNotificationSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  engagementId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaEngagement', default: null },
  type: {
    type: String,
    enum: ['client.assign', 'document.upload', 'document.verify', 'document.reject', 'task.assign', 'task.due', 'lead.assign', 'workflow', 'deadline.reminder', 'deadline.escalate', 'task.escalate'],
    required: true,
  },
  message: { type: String, required: true, trim: true, maxlength: 200 },
  link: { type: String, trim: true, maxlength: 300, default: '' },
  dedupeKey: { type: String, trim: true, maxlength: 120, default: undefined },
  readAt: { type: Date, default: null },
}, { timestamps: true });

caNotificationSchema.index({ owner: 1, recipient: 1, readAt: 1, createdAt: -1 });
caNotificationSchema.index({ dedupeKey: 1 }, { unique: true, sparse: true });

export default mongoose.model('CaNotification', caNotificationSchema);
