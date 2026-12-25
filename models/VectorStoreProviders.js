import mongoose from "mongoose";

const VectorStoreProviderSchema = new mongoose.Schema({
    provider: {
        type: String,
        required: true,
        unique: true
    },
    models: [{
        type: String,
        required: true
    }]
},{collection:"VectorStoreProvider"});

export default mongoose.model('VectorStoreProvider', VectorStoreProviderSchema);