import mongoose from 'mongoose';

// Permanent audit trail of policy acceptances. Written on registration
// (ToS+Privacy) and on explicit re-acceptance; never updated or deleted.
const consentRecordSchema = new mongoose.Schema(
    {
        owner: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        policy: {
            type: String,
            required: true,
            trim: true,
            maxlength: 120,
        },
        version: {
            type: String,
            required: true,
            trim: true,
            maxlength: 40,
        },
        acceptedAt: {
            type: Date,
            default: Date.now,
        },
    },
    {
        timestamps: false,
    }
);

consentRecordSchema.index({ owner: 1, acceptedAt: -1 });

const ConsentRecord = mongoose.model('ConsentRecord', consentRecordSchema);

export default ConsentRecord;
