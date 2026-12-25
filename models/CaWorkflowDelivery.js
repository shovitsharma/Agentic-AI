import mongoose from 'mongoose';

const caWorkflowDeliverySchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  workflow: { type: mongoose.Schema.Types.ObjectId, ref: 'CaWorkflow', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true },
  slot: { type: Number, required: true },
  actionIndex: { type: Number, required: true },
  channel: { type: String, enum: ['email', 'whatsapp'], required: true },
  createdAt: { type: Date, default: Date.now },
}, { timestamps: true });

caWorkflowDeliverySchema.index(
  { workflow: 1, client: 1, slot: 1, actionIndex: 1, channel: 1 },
  { unique: true },
);

export default mongoose.model('CaWorkflowDelivery', caWorkflowDeliverySchema);
