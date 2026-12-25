import mongoose from 'mongoose';

const contactSchema = new mongoose.Schema({
    batchCallId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'BatchCall',
        required: true,
        index: true
    },
    campaignName:{
        type:String,
    },
   campaignId:{
        type: String,
        required: [true, 'Campaign ID is required']
    },
    owner: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    agentDisplayName:{
        type:String
    },
    agentId: {
        type: String,
        required: true,
        index: true
    },
    phoneNumber: {
        type: String,
        required: true,
        index: true
    },
    dynamicData: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    },
    sourceFile: {
        type: String,
        required: true
    },
    rowIndex: {
        type: Number,
        required: true
    },
    scheduledDateTime: {
        type: Date,
        default: null
    },
    status: {
        type: String,
        enum: ['pending', 'processing', 'completed', 'failed', 'cancelled'],
        default: 'pending',
        index: true
    },
    callResult: {
        callId: String,
        duration: Number,
        callStatus: String,
        errorMessage: String,
        callStartedAt: Date,
        callEndedAt: Date
    },
    retryCount: {
        type: Number,
        default: 0
    },
    processedAt: {
        type: Date,
        default: null
    }
}, {
    timestamps: true
});

contactSchema.index({ batchCallId: 1, status: 1 });
contactSchema.index({ batchCallId: 1, phoneNumber: 1, updatedAt: -1 });
contactSchema.index({ owner: 1, status: 1 });
contactSchema.index({ agentId: 1, status: 1 });
contactSchema.index({ scheduledDateTime: 1, status: 1 });

contactSchema.methods.getFormattedDynamicData = function() {
    const formatted = {};
    Object.entries(this.dynamicData).forEach(([key, value]) => {
        const cleanKey = key.replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
        formatted[cleanKey] = value;
    });
    return formatted;
};

contactSchema.statics.getByBatchCallId = function(batchCallId, status = null) {
    const query = { batchCallId };
    if (status) {
        query.status = status;
    }
    return this.find(query).sort({ rowIndex: 1 });
};

contactSchema.statics.getPendingContacts = function(batchCallId) {
    return this.find({ 
        batchCallId, 
        status: 'pending' 
    }).sort({ rowIndex: 1 });
};

const Contact = mongoose.model('Contact', contactSchema);

export default Contact;
