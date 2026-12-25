import mongoose from "mongoose";
const { Schema } = mongoose;

const configurationBlueprintSchema = new Schema({
    name: {
        type: String,
        required: [true, 'Name is required'],
        trim: true
    },
    type: {
        type: String,
        required: [true, 'Type is required'],
        enum: ['STT', 'TTS', 'LLM'],
        trim: true
    },
    parameters: {
        type: Map,
        of: Schema.Types.Mixed,
        required: [true, 'Parameters are required']
    },
    owner: {
        type: Schema.Types.ObjectId,
        ref: 'Users',
        required: true
    }
}, {
    timestamps: true
});

const ConfigurationBlueprint = mongoose.model('ConfigurationBlueprint', configurationBlueprintSchema);

export default ConfigurationBlueprint