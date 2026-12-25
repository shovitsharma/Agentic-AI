import mongoose from 'mongoose';
const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  productId: { type: String, trim: true, default: '' }, name: { type: String, required: true, trim: true },
  description: { type: String, trim: true, default: '' }, price: { type: String, trim: true, default: '' },
  currency: { type: String, trim: true, default: 'INR' }, imageUrl: { type: String, trim: true, default: '' },
  active: { type: Boolean, default: true },
}, { timestamps: true });
schema.index({ workspaceId: 1, productId: 1 });
export default mongoose.model('WhatsAppProduct', schema);
