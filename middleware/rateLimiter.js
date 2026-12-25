import rateLimit from "express-rate-limit";
import { RedisStore } from "rate-limit-redis";
import getRedisClient from "../config/redis.js";

const redisClient = getRedisClient();

// A wedged Redis connection must never hold a sign-in or enquiry request open.
// Fail the store call after a short wait so express-rate-limit can pass the
// request through (passOnStoreError) instead of hanging it forever.
const sendWithTimeout = (client, ms = 1500) => (...args) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('Rate limiter store timed out')), ms);
  if (typeof timer.unref === 'function') timer.unref();
  Promise.resolve(client.call(...args)).then(
    (value) => { clearTimeout(timer); resolve(value); },
    (error) => { clearTimeout(timer); reject(error); },
  );
});

const sendCommand = sendWithTimeout(redisClient);

const protectedRouteLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    limit: 50,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    store: new RedisStore({ sendCommand }),
    passOnStoreError: true,
    message: {
        success: false,
        message: 'too many requests from this ip, try again later.'
    },
    statusCode: 429
});

// Service-to-service traffic (crm_server) is bursty — lead webhooks and
// campaign polling — so it gets its own, looser budget.
const internalServiceLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    limit: 600,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    store: new RedisStore({ sendCommand }),
    passOnStoreError: true,
    message: {
        success: false,
        message: 'too many internal API requests, try again later.'
    },
    statusCode: 429
});

// Public enquiry form: five submissions per IP per 15 minutes. Kept separate
// from authenticated traffic so a busy office does not block its own staff.
const publicEnquiryLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    store: new RedisStore({ sendCommand }),
    passOnStoreError: true,
    message: {
        success: false,
        message: 'Too many enquiries from this address. Please try again later.'
    },
    statusCode: 429
});

export { internalServiceLimiter, publicEnquiryLimiter };
export default protectedRouteLimiter;