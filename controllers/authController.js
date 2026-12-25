import User from '../models/User.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import jwt from 'jsonwebtoken';
import { getCookieOptions } from '../config/constants.js';
import { getCached, setCached, deleteCached } from '../config/cached.js';
import { IMPERSONATION_COOKIE, clearImpersonationCookie, revokeSession, auditImpersonation, hashToken, impersonationEnabled } from '../services/impersonation.js';
import ImpersonationSession from '../models/ImpersonationSession.js';
import { closeImpersonationSockets } from '../config/websocket.js';

const register = async (req, res, next) => {
    const { email, password, name } = req.body;

    const existingUser = await User.findOne({ email });
    if (existingUser) {
        throw new ErrorHandler(409, `User with email ${email} already exists.`);
    }

    const user = new User({
        email,
        password,
        name
    });

    await user.save();

    const accessToken = user.generateAccessToken();
    const refreshToken = user.generateRefreshToken();
    user.refreshToken = refreshToken;
    await user.save({ validateBeforeSave: false });

    try {
        const { recordConsent } = await import('./consentController.js');
        await recordConsent(user._id);
    } catch (e) {
        console.error('[auth] consent ledger write failed:', e.message);
    }

    let userObj = user.toObject();
    delete userObj.password;
    delete userObj.refreshToken;

    res.status(201)
        .clearCookie(IMPERSONATION_COOKIE, { ...getCookieOptions(), maxAge: 0 })
        .cookie('RefreshToken', refreshToken, getCookieOptions())
        .cookie('AccessToken', accessToken, getCookieOptions())
        .json({
            success: true,
            message: 'User registered successfully',
            user: userObj
        });
};

const login = async (req, res, next) => {
    const { email, password } = req.body;

    if (!email || !password) {
        throw new ErrorHandler(404, 'Please provide email and password.');
    }

    const user = await User.findOne({ email }).select('+password +refreshToken');
    if (!user) {
        throw new ErrorHandler(404, "User doesn't exist. Create an account first.");
    }
    if (user.deletedAt) {
        throw new ErrorHandler(403, 'This account has been deactivated. Contact support.');
    }

    const isMatch = await user.isPasswordCorrect(password);
    if (!isMatch) {
        throw new ErrorHandler(400, 'Password is incorrect.');
    }

    const accessToken = user.generateAccessToken();
    const refreshToken = user.generateRefreshToken();

    user.refreshToken = refreshToken;
    await user.save();

    const cacheKey = `user:${user._id}`;
    await deleteCached(cacheKey);

    let userObj = user.toObject();
    delete userObj.password;
    delete userObj.refreshToken;

    res.status(200)
        .clearCookie(IMPERSONATION_COOKIE, { ...getCookieOptions(), maxAge: 0 })
        .cookie('RefreshToken', refreshToken, getCookieOptions())
        .cookie('AccessToken', accessToken, getCookieOptions())
        .json({
            success: true,
            message: 'Login successful. You have been logged out from all other devices.',
            data: userObj
        });
};

const refreshToken = async (req, res, next) => {
    const refreshToken = req.cookies.RefreshToken || req.body.refreshToken;

    if (!refreshToken) {
        throw new ErrorHandler(404, 'Refresh token required.');
    }

    try {
        const decoded = jwt.verify(refreshToken, process.env.REFRESH_TOKEN_KEY);

        const user = await User.findById(decoded.userId).select('+refreshToken');
        if (!user) {
            throw new ErrorHandler(404, 'User not found.');
        }
        if (user.deletedAt) {
            throw new ErrorHandler(403, 'This account has been deactivated.');
        }
        if (user.refreshToken !== refreshToken) {
            throw new ErrorHandler(403, 'Invalid refresh token.');
        }

        const accessToken = user.generateAccessToken();

        res.status(200)
            .cookie('AccessToken', accessToken, getCookieOptions())
            .json({
                success: true,
                accessToken
            });
    } catch (error) {
        if (error instanceof ErrorHandler) throw error;
        
        if (error.name === 'TokenExpiredError') {
            throw new ErrorHandler(401, 'Refresh token has expired, please login again');
        } else {
            throw new ErrorHandler(401, 'Invalid refresh token');
        }
    }
};

const getMe = async (req, res, next) => {
    const user = await User.findById(req.user._id).select('-password -refreshToken -__v');
    if (!user) {
        throw new ErrorHandler(404, 'User not found');
    }
    const actor = req.impersonation
        ? req.actor
        : await User.findById(req.actor._id).select('_id name email role').lean();

    res.set('Cache-Control', 'no-store').status(200).json({
        success: true,
        data: user,
        context: {
            actor: {
                _id: actor?._id,
                name: actor?.name,
                email: actor?.email,
                role: actor?.role,
            },
            tenant: req.impersonation ? { _id: user._id, name: user.name, email: user.email, businessName: user.businessName } : null,
            expiresAt: req.impersonation?.expiresAt || null,
            superAdminEnabled: impersonationEnabled(),
        },
    });
};

const logout = async (req, res, next) => {
    if (req.cookies?.[IMPERSONATION_COOKIE]) {
        const session = await ImpersonationSession.findOne({ tokenHash: hashToken(req.cookies[IMPERSONATION_COOKIE]), actorId: req.actor._id }).lean();
        const audit = session && await auditImpersonation(req, { action: 'stop', tenantId: session.tenantId, sessionId: session._id });
        await revokeSession(req.cookies[IMPERSONATION_COOKIE]);
        if (audit) await audit.updateOne({ $set: { statusCode: 200 } });
        closeImpersonationSockets(req.actor._id);
    }
    await User.findOneAndUpdate(
        { _id: req.actor._id },
        { $unset: { refreshToken: 1 } },
        { new: true }
    );

    const cacheKey = `user:${req.actor._id}`;
    await deleteCached(cacheKey);

      res.clearCookie("AccessToken", {...getCookieOptions(), maxAge : 0 });
      res.clearCookie("RefreshToken", {...getCookieOptions(), maxAge: 0});
      clearImpersonationCookie(res);

    res.status(200)
        .json({
            success: true,
            message: 'Logged out successfully',
            data: null
        });
};

const updateNotificationPrefs = async (req, res, next) => {    const patch = {};
    const { liveCallPopups, snoozedUntil, bulkMuted } = req.body || {};
    if (liveCallPopups !== undefined) {
        if (typeof liveCallPopups !== 'boolean') throw new ErrorHandler(400, 'liveCallPopups must be boolean');
        patch['notifications.liveCallPopups'] = liveCallPopups;
    }
    if (bulkMuted !== undefined) {
        if (typeof bulkMuted !== 'boolean') throw new ErrorHandler(400, 'bulkMuted must be boolean');
        patch['notifications.bulkMuted'] = bulkMuted;
    }
    if (snoozedUntil !== undefined) {
        if (snoozedUntil !== null) {
            const d = new Date(snoozedUntil);
            if (Number.isNaN(+d)) throw new ErrorHandler(400, 'snoozedUntil must be ISO date or null');
            patch['notifications.snoozedUntil'] = d;
        } else {
            patch['notifications.snoozedUntil'] = null;
        }
    }
    if (Object.keys(patch).length === 0) throw new ErrorHandler(400, 'Nothing to update');

    const user = await User.findByIdAndUpdate(req.user._id, { $set: patch }, { new: true })
        .select('notifications');
    const cacheKey = `user:${req.user._id}`;
    await deleteCached(cacheKey);

    res.status(200).json({ success: true, data: user.notifications });
};

const updatePreferences = async (req, res, next) => {
    const { defaultLanguage, smartFollowups, callRetry, defaultVoice, defaultProviders, defaultSpeech } = req.body || {};
    const patch = {};
    if (defaultLanguage !== undefined) {
        if (typeof defaultLanguage !== 'string') throw new ErrorHandler(400, 'defaultLanguage must be a string');
        patch.defaultLanguage = defaultLanguage.trim().slice(0, 40);
    }
    if (defaultVoice !== undefined) {
        if (typeof defaultVoice !== 'object' || defaultVoice === null) throw new ErrorHandler(400, 'defaultVoice must be an object');
        const str = (v, n) => {
            if (v === undefined) return undefined;
            if (typeof v !== 'string') throw new ErrorHandler(400, `${n} must be a string`);
            return v.trim().slice(0, 120);
        };
        const provider = str(defaultVoice.provider, 'defaultVoice.provider');
        const model = str(defaultVoice.model, 'defaultVoice.model');
        const language = str(defaultVoice.language, 'defaultVoice.language');
        const voice = str(defaultVoice.voice, 'defaultVoice.voice');
        if (provider !== undefined) patch['defaultVoice.provider'] = provider;
        if (model !== undefined) patch['defaultVoice.model'] = model;
        if (language !== undefined) patch['defaultVoice.language'] = language;
        if (voice !== undefined) patch['defaultVoice.voice'] = voice;
    }
    if (defaultProviders !== undefined) {
        if (typeof defaultProviders !== 'object' || defaultProviders === null) throw new ErrorHandler(400, 'defaultProviders must be an object');
        const str = (v, n) => {
            if (v === undefined) return undefined;
            if (typeof v !== 'string') throw new ErrorHandler(400, `${n} must be a string`);
            return v.trim().slice(0, 120);
        };
        for (const k of ['llmProvider', 'llmModel', 'sttProvider', 'sttModel', 'sttLanguage', 'realtimeProvider', 'realtimeModel']) {
            const v = str(defaultProviders[k], `defaultProviders.${k}`);
            if (v !== undefined) patch[`defaultProviders.${k}`] = v;
        }
    }
    if (defaultSpeech !== undefined) {
        if (typeof defaultSpeech !== 'object' || defaultSpeech === null) throw new ErrorHandler(400, 'defaultSpeech must be an object');
        const num = (v, n, min, max) => {
            if (v === undefined) return undefined;
            if (typeof v !== 'number' || Number.isNaN(v)) throw new ErrorHandler(400, `${n} must be a number`);
            if (v < min || v > max) throw new ErrorHandler(400, `${n} out of range`);
            return v;
        };
        const m = {
            'vadMinSpeechDuration': num(defaultSpeech.vadMinSpeechDuration, 'defaultSpeech.vadMinSpeechDuration', 0, 5),
            'vadMinSilenceDuration': num(defaultSpeech.vadMinSilenceDuration, 'defaultSpeech.vadMinSilenceDuration', 0, 5),
            'vadPrefixPaddingDuration': num(defaultSpeech.vadPrefixPaddingDuration, 'defaultSpeech.vadPrefixPaddingDuration', 0, 5),
            'vadMaxBufferedSpeech': num(defaultSpeech.vadMaxBufferedSpeech, 'defaultSpeech.vadMaxBufferedSpeech', 1, 200),
            'vadActivationThreshold': num(defaultSpeech.vadActivationThreshold, 'defaultSpeech.vadActivationThreshold', 0, 1),
            'temperature': num(defaultSpeech.temperature, 'defaultSpeech.temperature', 0, 2),
        };
        for (const [k, v] of Object.entries(m)) if (v !== undefined) patch[`defaultSpeech.${k}`] = v;
        const sr = defaultSpeech.vadSampleRate;
        if (sr !== undefined) {
            if (sr !== 8000 && sr !== 16000) throw new ErrorHandler(400, 'defaultSpeech.vadSampleRate must be 8000 or 16000');
            patch['defaultSpeech.vadSampleRate'] = sr;
        }
    }
    if (smartFollowups !== undefined) {
        if (typeof smartFollowups !== 'object' || smartFollowups === null) {
            throw new ErrorHandler(400, 'smartFollowups must be an object');
        }
        const { rememberCallers, autoCallbacks } = smartFollowups;
        if (rememberCallers !== undefined) {
            if (typeof rememberCallers !== 'boolean') throw new ErrorHandler(400, 'rememberCallers must be boolean');
            patch['smartFollowups.rememberCallers'] = rememberCallers;
        }
        if (autoCallbacks !== undefined) {
            if (typeof autoCallbacks !== 'boolean') throw new ErrorHandler(400, 'autoCallbacks must be boolean');
            patch['smartFollowups.autoCallbacks'] = autoCallbacks;
        }
    }
    if (callRetry !== undefined) {
        if (typeof callRetry !== 'object' || callRetry === null || Array.isArray(callRetry)) {
            throw new ErrorHandler(400, 'callRetry must be an object');
        }
        const { enabled, maxRetries, intervalMinutes } = callRetry;
        if (enabled !== undefined) {
            if (typeof enabled !== 'boolean') throw new ErrorHandler(400, 'callRetry.enabled must be boolean');
            patch['callRetry.enabled'] = enabled;
        }
        const retryNumber = (value, name, min, max) => {
            if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
                throw new ErrorHandler(400, `${name} must be an integer ${min}-${max}`);
            }
            return value;
        };
        if (maxRetries !== undefined) {
            patch['callRetry.maxRetries'] = retryNumber(maxRetries, 'callRetry.maxRetries', 0, 10);
        }
        if (intervalMinutes !== undefined) {
            patch['callRetry.intervalMinutes'] = retryNumber(intervalMinutes, 'callRetry.intervalMinutes', 1, 1440);
        }
    }
    if (Object.keys(patch).length === 0) throw new ErrorHandler(400, 'Nothing to update');

    const user = await User.findByIdAndUpdate(req.user._id, { $set: patch }, { new: true })
        .select('defaultLanguage smartFollowups callRetry defaultVoice defaultProviders defaultSpeech');
    const cacheKey = `user:${req.user._id}`;
    await deleteCached(cacheKey);

    res.status(200).json({
        success: true,
        data: { defaultLanguage: user.defaultLanguage, smartFollowups: user.smartFollowups, callRetry: user.callRetry, defaultVoice: user.defaultVoice, defaultProviders: user.defaultProviders, defaultSpeech: user.defaultSpeech },
    });
};

const updateBusinessProfile = async (req, res, next) => {
    const { businessName } = req.body || {};
    if (typeof businessName !== 'string') throw new ErrorHandler(400, 'businessName must be a string');

    const user = await User.findByIdAndUpdate(
        req.user._id,
        { $set: { businessName: businessName.trim().slice(0, 120) } },
        { new: true }
    ).select('businessName');
    const cacheKey = `user:${req.user._id}`;
    await deleteCached(cacheKey);

    res.status(200).json({ success: true, data: { businessName: user.businessName } });
};


export { register, login, getMe, logout, refreshToken, updateNotificationPrefs, updateBusinessProfile, updatePreferences };
