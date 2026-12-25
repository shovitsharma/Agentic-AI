import mongoose from 'mongoose';
const { Schema } = mongoose;
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';

const userSchema = Schema({
    email: {
        type: String,
        required: true,
        unique: true,
        lowercase: true,
        trim: true
    },
    password: {
        type: String,
        required: function() {
            return !this.googleId;  
        },
        minlength: 6
    },
    name: {
        type: String,
        required: true,
        trim: true
    },
    googleId: {
        type: String,
        unique: true,
        sparse: true
    },
    avatar: String,
    businessName: { type: String, trim: true, maxlength: 120, default: "" },
    defaultLanguage: { type: String, trim: true, maxlength: 40, default: "" },
    defaultCountryCode: { type: String, trim: true, match: /^\d{1,3}$/, default: "91" },
    defaultVoice: {
        provider: { type: String, trim: true, maxlength: 60, default: "" },
        model: { type: String, trim: true, maxlength: 120, default: "" },
        language: { type: String, trim: true, maxlength: 20, default: "" },
        voice: { type: String, trim: true, maxlength: 120, default: "" },
    },
    defaultProviders: {
        llmProvider: { type: String, trim: true, maxlength: 60, default: "" },
        llmModel: { type: String, trim: true, maxlength: 120, default: "" },
        sttProvider: { type: String, trim: true, maxlength: 60, default: "" },
        sttModel: { type: String, trim: true, maxlength: 120, default: "" },
        sttLanguage: { type: String, trim: true, maxlength: 20, default: "" },
        realtimeProvider: { type: String, trim: true, maxlength: 60, default: "" },
        realtimeModel: { type: String, trim: true, maxlength: 120, default: "" },
    },
    defaultSpeech: {
        vadMinSpeechDuration: { type: Number, default: 0.5 },
        vadMinSilenceDuration: { type: Number, default: 0.5 },
        vadPrefixPaddingDuration: { type: Number, default: 0.5 },
        vadMaxBufferedSpeech: { type: Number, default: 50 },
        vadActivationThreshold: { type: Number, default: 0.5 },
        vadSampleRate: { type: Number, default: 16000 },
        temperature: { type: Number, default: 0.7 },
    },
    smartFollowups: {
        rememberCallers: { type: Boolean, default: true },
        autoCallbacks: { type: Boolean, default: false }
    },
    callRetry: {
        enabled: { type: Boolean, default: false },
        maxRetries: { type: Number, default: 2, min: 0, max: 10 },
        intervalMinutes: { type: Number, default: 30, min: 1, max: 1440 }
    },
    role: {
        type: String,
        enum: ['user', 'admin', 'super_admin'],
        default: 'user'
    },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Users', default: null, index: true },
    whatsappRole: { type: String, enum: ['owner', 'admin', 'agent', 'read_only'], default: 'agent' },
    // CA workspace staff role. The workspace owner is always admin; staff
    // accounts default to employee and can be promoted by the owner.
    caRole: { type: String, enum: ['admin', 'manager', 'employee'], default: 'employee' },
    caBranchId: { type: Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
    caAllowedBranchIds: { type: [{ type: Schema.Types.ObjectId, ref: 'CaBranch' }], default: [] },
    caCustomRoleId: { type: Schema.Types.ObjectId, ref: 'CaCustomRole', default: null, index: true },
    appointmentRole: { type: String, enum: ['receptionist', 'viewer'], default: 'viewer' },
    appointmentActive: { type: Boolean, default: true },
    whatsappAiBot: { enabled: { type: Boolean, default: false }, systemPrompt: { type: String, default: '' }, servicesAndPrices: { type: String, default: '' }, model: { type: String, default: '' }, groqApiKey: { type: String, select: false, default: '' } },
    refreshToken: String,
    // Soft delete: stamped logins go dark (no sign-in, no sessions,
    // no impersonation) while all workspace data stays in place.
    deletedAt: { type: Date, default: null, index: true },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'Users', default: null },
    // Master switch for AI auto-calling of ad enquiries (Enquiries page toggle).
    // OFF = new enquiries are still saved, but never dialed until resumed.
    fbCallingPaused: { type: Boolean, default: false },
    notifications: {
        liveCallPopups: { type: Boolean, default: true },
        snoozedUntil: { type: Date, default: null },
        bulkMuted: { type: Boolean, default: true }
    }
}, {
    timestamps: true
});

userSchema.pre("save", async function (next) {
    try {
        if (!this.isModified("password")) return next();

        const user = this;
        const hash = await bcrypt.hash(user.password, 10);
        user.password = hash;
        next();
    } catch (err) {
        next(err);
    }
});

userSchema.pre('updateOne', function (next) {
    const update = this.getUpdate();

    if (update.password) {
        bcrypt.hash(update.password, 10, (err, hash) => {
            if (err) {
                return next(err);
            }
            this.setUpdate({ $set: { password: hash } });
            next();
        });
    } else {
        next();
    }
});

userSchema.methods.isPasswordCorrect = async function (password) {
    return await bcrypt.compare(password, this.password);
}

userSchema.methods.generateRefreshToken = function () {
    return jwt.sign(
        { userId: this._id },
        process.env.REFRESH_TOKEN_KEY,
        { expiresIn: process.env.REFRESH_TOKEN_EXPIRY }
    );
}

userSchema.methods.generateAccessToken = function () {
    return jwt.sign(
        {
            userId: this._id,
            email: this.email,
            name: this.name
        },
        process.env.ACCESS_TOKEN_KEY,
        { expiresIn: process.env.ACCESS_TOKEN_EXPIRY }
    );
}

const User = mongoose.model("Users", userSchema);
export default User;
