import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  contactId: { type: mongoose.Schema.Types.ObjectId, ref: 'WhatsAppContact', required: true },
  unreadCount: { type: Number, default: 0, min: 0 },
  lastMessageAt: { type: Date, default: null },
  lastMessagePreview: { type: String, default: '' },
  lastInboundAt: { type: Date, default: null },
  assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

schema.index({ workspaceId: 1, contactId: 1 }, { unique: true });
schema.index({ workspaceId: 1, lastMessageAt: -1 });

export default mongoose.model('WhatsAppConversation', schema);
