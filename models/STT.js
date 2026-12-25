import mongoose from "mongoose";

const STTSchema = new mongoose.Schema({
    provider: { type: String, required: true },
    models: [{ type: String, required: true }],
    languages: [{
        code: { type: String, required: true },
        name: { type: String, required: true }
    }]
}, { timestamps: true });

const STT = mongoose.model('STT', STTSchema);

export default STT;