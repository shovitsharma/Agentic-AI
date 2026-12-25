import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  shortcut: { type: String, required: true, trim: true, lowercase: true },
  title: { type: String, required: true, trim: true },
  content: { type: String, required: true, trim: true },
  category: { type: String, trim: true, default: 'General' },
  usageCount: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

schema.index({ workspaceId: 1, shortcut: 1 }, { unique: true });
export default mongoose.model('WhatsAppQuickReply', schema);
