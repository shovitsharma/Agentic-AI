import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true },
  color: { type: String, default: '#64748b' },
}, { timestamps: true });
schema.index({ workspaceId: 1, name: 1 }, { unique: true });
export default mongoose.model('WhatsAppTag', schema);
