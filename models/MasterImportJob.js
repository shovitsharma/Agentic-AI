import mongoose from 'mongoose';

const errorSampleSchema = new mongoose.Schema({
  row: { type: Number, required: true },
  message: { type: String, required: true }
}, { _id: false });

const masterImportJobSchema = new mongoose.Schema({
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
  groupId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'MasterGroup',
    default: null,
    index: true
  },
  status: {
    type: String,
    enum: ['queued', 'processing', 'completed', 'partial', 'failed'],
    default: 'queued',
    index: true
  },
  fileName: { type: String, required: true },
  fileId: { type: mongoose.Schema.Types.ObjectId, default: null },
  mapping: { type: mongoose.Schema.Types.Mixed, default: {} },
  duplicatePolicy: {
    type: String,
    enum: ['skip', 'overwrite'],
    default: 'skip'
  },
  totalRows: { type: Number, default: 0 },
  processedRows: { type: Number, default: 0 },
  imported: { type: Number, default: 0 },
  updated: { type: Number, default: 0 },
  skipped: { type: Number, default: 0 },
  failed: { type: Number, default: 0 },
  errorSamples: { type: [errorSampleSchema], default: [] },
  message: { type: String, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null }
}, { timestamps: true });

masterImportJobSchema.index({ workspaceId: 1, createdAt: -1 });
masterImportJobSchema.index({ workspaceId: 1, sheetId: 1, status: 1 });

export default mongoose.model('MasterImportJob', masterImportJobSchema);
