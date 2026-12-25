import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true },
  triggerType: { type: String, required: true, trim: true },
  triggerCondition: { type: mongoose.Schema.Types.Mixed, default: {} },
  actionType: { type: String, required: true, trim: true },
  actionData: { type: mongoose.Schema.Types.Mixed, default: {} },
  enabled: { type: Boolean, default: true },
  executionCount: { type: Number, default: 0, min: 0 },
  lastExecutedAt: { type: Date, default: null },
}, { timestamps: true, minimize: false });

schema.index({ workspaceId: 1, name: 1 }, { unique: true });
export default mongoose.model('WhatsAppAutomation', schema);
