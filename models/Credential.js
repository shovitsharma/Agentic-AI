import mongoose from 'mongoose';

// Per-user credential vault. Secrets are AES-256-GCM envelopes at rest and
// are NEVER returned by the API — list shows labels + rotation state only.
// Rotation here is the propagation mechanism: integrations read the vault
// on every call, so the next call after rotation uses the new secret.
const credentialSchema = new mongoose.Schema(
    {
        owner: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        label: {
            type: String,
            required: true,
            trim: true,
            maxlength: 80,
        },
        kind: {
            type: String,
            trim: true,
            maxlength: 40,
            default: 'api-key',
        },
        secret: {
            type: String,
            required: true,
        },
        lastRotatedAt: {
            type: Date,
            default: Date.now,
        },
    },
    {
        timestamps: { createdAt: true, updatedAt: false },
    }
);

credentialSchema.index({ owner: 1, label: 1 }, { unique: true });

const Credential = mongoose.model('Credential', credentialSchema);

export default Credential;
