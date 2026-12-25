import mongoose from "mongoose";

const LLMSchema = new mongoose.Schema({
    provider: { type: String, required: true },
    models: { type: [String], required: true }
});

const LLM = mongoose.model('LLM', LLMSchema);

export default LLM;