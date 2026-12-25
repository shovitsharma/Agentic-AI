import mongoose from 'mongoose';

const ttsSchema = new mongoose.Schema({
  provider: {
    type: String,
    required: true
  },
  models: [
    {
      name: { type: String, required: true },
      languages: [
        {
          code: { type: String, required: true },
          name: { type: String, required: true }
        }
      ],
      voices: mongoose.Schema.Types.Mixed
    }
  ]
}, {
  timestamps: true
});

const TTS = mongoose.model('TTS', ttsSchema);

export default TTS;