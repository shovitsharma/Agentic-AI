import mongoose from 'mongoose';

const masterGroupSchema = new mongoose.Schema({
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, trim: true, maxlength: 300, default: '' },
  memberCount: { type: Number, default: 0, min: 0 },
  source: {
    type: String,
    enum: ['manual', 'sheet', 'upload'],
    default: 'manual'
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

masterGroupSchema.index({ workspaceId: 1, name: 1 }, { unique: true });
masterGroupSchema.index({ workspaceId: 1, updatedAt: -1 });

export default mongoose.model('MasterGroup', masterGroupSchema);
