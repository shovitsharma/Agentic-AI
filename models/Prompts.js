import mongoose from "mongoose";

const promptSchema = new mongoose.Schema({
  flow_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Flow',
    required: true
  },
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  form_data: {
    type: String,
    required: true
  },
  global_prompt: {
    type: String,
    required: true,
    trim: true
  }
}, {
  timestamps: true
});


const Prompt = mongoose.model('Prompt', promptSchema);

export default Prompt