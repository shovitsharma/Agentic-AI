import mongoose from 'mongoose';

const masterContactSchema = new mongoose.Schema({
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  sheetId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MasterSheet',
    required: true,
    index: true
  },
  // Normalized E.164 number. This is the dialable key and the dedupe key
  // inside a sheet, so it is stored outside the flexible data bag.
  phone: { type: String, required: true, trim: true },
  phoneRaw: { type: String, trim: true, default: '' },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  searchText: { type: String, default: '', index: false },
  source: { type: String, enum: ['manual', 'import'], default: 'manual' },
  importJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'MasterImportJob', default: null }
}, { timestamps: true });

masterContactSchema.index({ workspaceId: 1, sheetId: 1, phone: 1 }, { unique: true });
masterContactSchema.index({ workspaceId: 1, sheetId: 1, _id: 1 });
masterContactSchema.index({ workspaceId: 1, sheetId: 1, updatedAt: -1 });
masterContactSchema.index({ workspaceId: 1, sheetId: 1, 'data.name': 1 });

export default mongoose.model('MasterContact', masterContactSchema);
