import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  conversationId: { type: mongoose.Schema.Types.ObjectId, ref: 'WhatsAppConversation', required: true, index: true },
  campaignId: { type: mongoose.Schema.Types.ObjectId, ref: 'WhatsAppCampaign', default: null, index: true },
  direction: { type: String, enum: ['inbound', 'outbound'], required: true },
  type: { type: String, enum: ['text', 'image', 'video', 'audio', 'document', 'template', 'interactive', 'location', 'contacts', 'sticker', 'reaction', 'button', 'order', 'system'], default: 'text' },
  text: { type: String, default: '' },
  mediaId: { type: String, default: '' },
  mediaType: { type: String, default: '' },
  mediaCaption: { type: String, default: '' },
  content: { type: mongoose.Schema.Types.Mixed, default: null },
  category: { type: String, enum: ['marketing', 'utility', 'authentication', 'service'], default: 'service', index: true },
  templateName: { type: String, default: '' },
  templateLanguage: { type: String, default: '' },
  templateComponents: { type: mongoose.Schema.Types.Mixed, default: [] },
  flowId: { type: String, trim: true, default: '' },
  status: { type: String, enum: ['queued', 'sending', 'accepted', 'sent', 'delivered', 'read', 'failed', 'retryable'], default: 'queued' },
  attemptAt: { type: Date, default: null },
  attemptToken: { type: String, trim: true, default: '' },
  providerMessageId: { type: String, trim: true },
  idempotencyKey: { type: String, trim: true },
  error: { type: String, default: '' },
}, { timestamps: true });

schema.index({ workspaceId: 1, idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string', $gt: '' } } });
schema.index({ workspaceId: 1, providerMessageId: 1 }, { unique: true, partialFilterExpression: { providerMessageId: { $type: 'string', $gt: '' } } });
schema.index({ conversationId: 1, createdAt: 1 });

export default mongoose.model('WhatsAppMessage', schema);
