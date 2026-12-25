import crypto from 'crypto';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

/**
 * Constant-time comparison of a presented service token against SERVICE_TOKEN.
 * Returns false (never throws) when the env var is unset or the token is absent,
 * so callers can decide whether that means "disabled" or "fall through".
 */
export const isValidServiceToken = (token) => {
    const expected = process.env.SERVICE_TOKEN;
    if (!expected || !token) return false;

    const tokenBuf = Buffer.from(String(token));
    const expectedBuf = Buffer.from(expected);

    // timingSafeEqual throws on length mismatch, so check length first.
    return tokenBuf.length === expectedBuf.length && crypto.timingSafeEqual(tokenBuf, expectedBuf);
};

const serviceAuth = ErrorWrapper(async (req, res, next) => {
    const token = req.headers['x-service-token'];

    if (!process.env.SERVICE_TOKEN) {
        throw new ErrorHandler(503, 'Internal API disabled: SERVICE_TOKEN not configured');
    }

    if (!token) {
        throw new ErrorHandler(401, 'Service token missing');
    }

    if (!isValidServiceToken(token)) {
        throw new ErrorHandler(403, 'Invalid service token');
    }

    next();
});

export default serviceAuth;
