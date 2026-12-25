import mongoose from 'mongoose';

const fieldSchema = new mongoose.Schema({
  key: { type: String, required: true, trim: true },
  label: { type: String, required: true, trim: true, maxlength: 80 },
  type: {
    type: String,
    enum: ['text', 'number', 'email', 'phone', 'date', 'boolean', 'select'],
    default: 'text'
  },
  required: { type: Boolean, default: false },
  options: { type: [String], default: [] },
  indexed: { type: Boolean, default: false },
  visible: { type: Boolean, default: true },
  order: { type: Number, default: 0 },
  system: { type: Boolean, default: false }
}, { _id: false });

const masterSheetSchema = new mongoose.Schema({
  workspaceId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
    index: true
  },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  description: { type: String, trim: true, maxlength: 300, default: '' },
  fields: { type: [fieldSchema], default: [] },
  contactCount: { type: Number, default: 0, min: 0 },
  lastImportAt: { type: Date, default: null },
  lastImportJobId: { type: mongoose.Schema.Types.ObjectId, ref: 'MasterImportJob', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
}, { timestamps: true });

masterSheetSchema.index({ workspaceId: 1, name: 1 }, { unique: true });
masterSheetSchema.index({ workspaceId: 1, updatedAt: -1 });

export default mongoose.model('MasterSheet', masterSheetSchema);
