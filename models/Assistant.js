import mongoose from "mongoose";
const { Schema } = mongoose;

const additionalParameterSchema = Schema({
    key: { type: String, required: true },
    value: { type: String, required: true }
});

const configSchema = Schema({
    id: {
        type: Schema.Types.ObjectId,
        ref: 'ConfigurationBlueprint',
        required: true
    },
    additionalParameters: [additionalParameterSchema]
});

const assistantSchema = Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    instructions:{
        type:String,
        required:true
    },
    owner: {
        type: Schema.Types.ObjectId,
        ref: 'Users',
        required: true
    },
    isSelected: {
        type: Boolean,
        default: false
    },
    config: {
        STT: configSchema,
        TTS: configSchema,
        LLM: configSchema
    }
}, {
    timestamps: true
});

const Assistant = mongoose.model('Assistant', assistantSchema);

export default Assistant