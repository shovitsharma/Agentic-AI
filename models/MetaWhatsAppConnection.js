import mongoose from 'mongoose';

const metaWhatsAppConnectionSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  flow: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', required: true },
  phone_number_id: { type: String, required: true, trim: true },
  waba_id: { type: String, required: true, trim: true },
  access_token: { type: String, required: true },
  display_phone_number: { type: String, default: '' },
  verified_name: { type: String, default: '' },
  quality_rating: { type: String, default: '' },
  enabled: { type: Boolean, default: true },
  last_validated_at: { type: Date, default: Date.now },
}, { timestamps: true });

metaWhatsAppConnectionSchema.index({ owner: 1, flow: 1 }, { unique: true });

export default mongoose.model('MetaWhatsAppConnection', metaWhatsAppConnectionSchema);
