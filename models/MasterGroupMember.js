import mongoose from 'mongoose';

const masterGroupMemberSchema = new mongoose.Schema({
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  groupId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MasterGroup',
    required: true,
    index: true
  },
  contactId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MasterContact',
    required: true,
    index: true
  },
  sheetId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MasterSheet',
    required: true
  },
  // Snapshot of the dialable number. Group launches can read this collection
  // without joining every master contact document.
  phone: { type: String, required: true, trim: true },
  addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

// One number appears at most once in a group even when it exists in several
// sheets. This prevents duplicate dialing.
masterGroupMemberSchema.index({ workspaceId: 1, groupId: 1, phone: 1 }, { unique: true });
masterGroupMemberSchema.index({ workspaceId: 1, groupId: 1, _id: 1 });
masterGroupMemberSchema.index({ workspaceId: 1, contactId: 1 });
masterGroupMemberSchema.index({ workspaceId: 1, sheetId: 1 });

export default mongoose.model('MasterGroupMember', masterGroupMemberSchema);
