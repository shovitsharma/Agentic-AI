import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  wabaId: { type: String, required: true, index: true },
  name: { type: String, required: true, trim: true, index: true },
  metaId: { type: String, trim: true, default: '' },
  language: { type: String, default: 'en_US' },
  category: { type: String, enum: ['MARKETING', 'UTILITY', 'AUTHENTICATION'], default: 'UTILITY' },
  components: { type: mongoose.Schema.Types.Mixed, default: [] },
  status: { type: String, enum: ['APPROVED', 'REJECTED', 'PENDING', 'PAUSED', 'DISABLED', 'DRAFT'], default: 'PENDING' },
  libraryId: { type: String, default: '' },
  draftMetadata: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });

schema.index({ workspaceId: 1, wabaId: 1, name: 1, language: 1 }, { unique: true });

export default mongoose.model('WhatsAppTemplate', schema);
