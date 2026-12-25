import mongoose from "mongoose";

const RealtimeAPISchema = new mongoose.Schema({
    provider: { type: String, required: true },
    models: [{
        name: { type: String, required: true },
        languages: [{
            code: { type: String, required: true },
            name: { type: String, required: true }
        }],
        voices: [{ type: String }]
    }]
}, { timestamps: true, collection: 'realtimeapis' });

RealtimeAPISchema.index({ provider: 1 });

const RealtimeAPI = mongoose.model('RealtimeAPI', RealtimeAPISchema);

export default RealtimeAPI;
