import mongoose from 'mongoose';

const batchCallSchema = new mongoose.Schema({
    batchName:{
        type:String
    },
    campaignName:{
        type:String
    },
    owner: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: [true, 'Owner is required']
    },
    agentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Flow',
        required: [true, 'Agent ID is required']
    },
    campaignId:{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Campaign',
        required: [true, 'Campaign ID is required']
    },
    sipTrunkId: {
        type: String,
        default: ''
    },
    recurringRunKey: {
        type: String,
        unique: true,
        sparse: true,
        index: true
    },
    documents: [{
        filename: String,
        filepath: String,
        public_id: String,
        fileSize: Number,
        fileType: String,
        contactsCount: Number // Track contacts per file
    }],
    scheduledDateTime: {
        type: Date,
        validate: {
            validator: function(v) {
                return !v || new Date(v) > new Date();
            },
            message: 'Scheduled date must be in the future'
        }
    },
    // Keep phoneNumbers for backward compatibility, but now it's more of a summary
    phoneNumbers: [{
        type: String,
        validate: {
            validator: function(v) {
                return /^(\+?\d{1,3}[-.]?)?\d{10}$/.test(v);
            },
            message: props => `${props.value} is not a valid phone number!`
        }
    }],
    // Add new fields for better tracking
    totalContacts: {
        type: Number,
        required: true,
        default: 0
    },
    contactsProcessed: {
        type: Number,
        default: 0
    },
    contactsCompleted: {
        type: Number,
        default: 0
    },
    contactsFailed: {
        type: Number,
        default: 0
    },
    status: {
        type: String,
        enum: ['scheduled', 'running','processing', 'completed', 'failed', 'cancelled','paused','initiated','in_progress','pending','error'],
        default: 'processing'
    },
    completedAt: {
        type: Date
    },
    failedAt: {
        type: Date
    },
    errorMessage: {
        type: String
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
});



batchCallSchema.virtual('progressPercentage').get(function() {
    if (this.totalContacts === 0) return 0;
    return Math.round((this.contactsProcessed / this.totalContacts) * 100);
});

batchCallSchema.virtual('successRate').get(function() {
    if (this.contactsProcessed === 0) return 0;
    return Math.round((this.contactsCompleted / this.contactsProcessed) * 100);
});

batchCallSchema.methods.updateContactStats = async function() {
    const Contact = mongoose.model('Contact');
    
    const stats = await Contact.aggregate([
        { $match: { batchCallId: this._id } },
        {
            $group: {
                _id: '$status',
                count: { $sum: 1 }
            }
        }
    ]);
    
    this.contactsProcessed = 0;
    this.contactsCompleted = 0;
    this.contactsFailed = 0;
    
    stats.forEach(stat => {
        switch (stat._id) {
            case 'completed':
                this.contactsCompleted = stat.count;
                this.contactsProcessed += stat.count;
                break;
            case 'failed':
                this.contactsFailed = stat.count;
                this.contactsProcessed += stat.count;
                break;
            case 'processing':
                this.contactsProcessed += stat.count;
                break;
        }
    });
    
    // Update batch status based on contact completion
    if (this.contactsProcessed === this.totalContacts) {
        if (this.contactsFailed === this.totalContacts) {
            this.status = 'failed';
            this.failedAt = new Date();
        } else {
            this.status = 'completed';
            this.completedAt = new Date();
        }
    }
    
    return this.save();
};

batchCallSchema.statics.getWithStats = function(batchCallId) {
    return this.findById(batchCallId).populate('owner', 'name email');
};

const BatchCall = mongoose.model('BatchCall', batchCallSchema);

export default BatchCall;
