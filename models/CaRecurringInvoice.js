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
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  engagementId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaEngagement', default: null },
  name: { type: String, trim: true, required: true, maxlength: 120 },
  items: { type: [itemSchema], required: true, validate: (rows) => rows.length > 0 && rows.length <= 50 },
  frequency: { type: String, enum: ['monthly', 'quarterly', 'yearly'], required: true },
  dayOfMonth: { type: Number, required: true, min: 1, max: 31 },
  dueInDays: { type: Number, default: 14, min: 0, max: 180 },
  nextRunAt: { type: Date, required: true, index: true },
  lastRunAt: { type: Date, default: null },
  lastInvoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', default: null },
  status: { type: String, enum: ['active', 'paused', 'cancelled'], default: 'active', index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

schema.index({ owner: 1, status: 1, nextRunAt: 1 });

export default mongoose.model('CaRecurringInvoice', schema);
