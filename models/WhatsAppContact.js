import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, trim: true, default: '' },
  phone: { type: String, trim: true, required: true },
  email: { type: String, trim: true, lowercase: true, default: '' },
  company: { type: String, trim: true, default: '' },
  secondaryMobile: { type: String, trim: true, default: '' },
  occupation: { type: String, trim: true, default: '' },
  status: { type: String, enum: ['active', 'blocked'], default: 'active' },
  source: { type: String, trim: true, default: 'manual' },
  tags: { type: [String], default: [] },
  // Mixed keeps legacy string notes readable while new writes use note objects.
  notes: { type: mongoose.Schema.Types.Mixed, default: [] },
  botMemory: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });

schema.index({ workspaceId: 1, phone: 1 }, { unique: true });
schema.index({ workspaceId: 1, name: 1 });

export default mongoose.model('WhatsAppContact', schema);
