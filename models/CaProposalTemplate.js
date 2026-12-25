import mongoose from 'mongoose';

const itemSchema = new mongoose.Schema({
  description: { type: String, required: true, trim: true, maxlength: 300 },
  quantity: { type: Number, required: true, min: 1 },
  unitPricePaise: { type: Number, required: true, min: 0 },
  discountBps: { type: Number, default: 0, min: 0, max: 10000 },
  taxBps: { type: Number, default: 0, min: 0, max: 2800 },
}, { _id: false });

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  service: { type: String, required: true, trim: true, maxlength: 80 },
  scope: { type: String, required: true, trim: true, maxlength: 5000 },
  terms: { type: String, trim: true, maxlength: 5000, default: '' },
  items: { type: [itemSchema], required: true, validate: (rows) => rows.length > 0 && rows.length <= 50 },
  archivedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ owner: 1, name: 1 }, { unique: true });

export default mongoose.model('CaProposalTemplate', schema);
