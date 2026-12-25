import mongoose from "mongoose";
const { Schema } = mongoose;

const documentSchema = Schema({
    filename: {
        type: String,
        required: true
    },
    filepath: {
        type: String,
        required: true
    },
    public_id: {
        type: String,
        required: true
    },
    fileSize: {
        type: Number,
        required: true
    },
    fileType: {
        type: String,
        required: true
    }
});

const knowledgeBaseSchema = Schema({
    name: {
        type: String,
        required: [true, 'Name is required'],
        trim: true
    },
    documents: [documentSchema],
    owner: {
        type: Schema.Types.ObjectId,
        ref: 'Users',
        required: true
    },
    assistant: {
        type: Schema.Types.ObjectId,
        ref: 'Assistant',
        required: true
    }
}, {
    timestamps: true
});

const KnowledgeBase = mongoose.model('KnowledgeBase', knowledgeBaseSchema);

export default KnowledgeBase