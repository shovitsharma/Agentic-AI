import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  flowId: { type: String, required: true, trim: true, index: true },
  messageId: { type: String, required: true, trim: true, index: true },
  customerPhone: { type: String, required: true, trim: true, index: true },
  status: { type: String, enum: ['SENT', 'OPENED', 'COMPLETED', 'FAILED'], default: 'SENT' },
  lastScreen: { type: String, trim: true, default: 'START' },
  responseData: { type: mongoose.Schema.Types.Mixed, default: {} },
  errorDetails: { type: String, trim: true, default: '' },
  sentAt: { type: Date, default: Date.now },
  completedAt: { type: Date, default: null },
}, { timestamps: true, minimize: false });

schema.index({ workspaceId: 1, flowId: 1, completedAt: -1 });
schema.index({ workspaceId: 1, messageId: 1, flowId: 1 }, { unique: true });

export default mongoose.model('WhatsAppFlowLog', schema);
