import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import User from '../models/User.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { getCached, setCached, deleteCached } from '../config/cached.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { getCookieOptions } from '../config/constants.js';
import { isValidServiceToken } from './serviceAuth.js';
import { resolveImpersonation } from '../services/impersonation.js';

const verifyJWT = ErrorWrapper(async (req, res, next) => {
  if (req.authResolved) return next();
  // Service-to-service impersonation: a trusted caller (crm_server) presents the
  // shared service token plus the node user it is acting for. Everything
  // downstream keeps scoping by req.user, so per-user isolation is unchanged.
  const serviceToken = req.headers['x-service-token'];
  if (serviceToken) {
    if (!isValidServiceToken(serviceToken)) {
      throw new ErrorHandler(403, 'Invalid service token');
    }

    const voiceUserId = req.headers['x-voice-user-id'];
    if (!voiceUserId) {
      throw new ErrorHandler(400, 'x-voice-user-id header is required with a service token');
    }
    if (!mongoose.isValidObjectId(voiceUserId)) {
      throw new ErrorHandler(400, 'x-voice-user-id is not a valid id');
    }

    const cacheKey = `user:${voiceUserId}`;
    let user = await getCached(cacheKey);

    if (!user) {
      user = await User.findById(voiceUserId).select('+refreshToken');
      if (!user) {
        throw new ErrorHandler(404, 'Impersonated user not found.');
      }
      await setCached(cacheKey, user, 600);
    }
    if (user.deletedAt) {
      throw new ErrorHandler(403, 'This account has been deactivated.');
    }

    req.user = user;
    req.actor = user;
    req.isServiceCall = true;
    req.authResolved = true;
    return next();
  }

  const accessToken = req.cookies?.AccessToken || req.headers.authorization?.split(' ')[1];

  if (!accessToken) {
    throw new ErrorHandler(403, 'Access token missing.');
  }

  try {
    const decoded = jwt.verify(accessToken, process.env.ACCESS_TOKEN_KEY);
    const cacheKey = `user:${decoded.userId}`;

    let user = await getCached(cacheKey);

    if (!user) {
      user = await User.findById(decoded.userId).select('+refreshToken');
      if (!user) {
        throw new ErrorHandler(404, 'User not found.');
      }
      await setCached(cacheKey, user, 600);
    }
    if (user.deletedAt) {
      throw new ErrorHandler(403, 'This account has been deactivated.');
    }

    req.actor = user;
    req.user = user;
    // These endpoints always operate on the real login, even while a tenant
    // session is active. /auth/me and product routes use the effective owner.
    const actorOnly = /^\/api\/auth\/(impersonation|tenants|logout)(\/|\?|$)/.test(req.originalUrl || '');
    if (!actorOnly) await resolveImpersonation(req, res);
    req.authResolved = true;
    next();
  } catch (error) {
    if (error instanceof ErrorHandler) throw error;

    if (error.name === 'TokenExpiredError') {
      throw new ErrorHandler(401, 'Access token expired.');
    } else if (error.name === 'JsonWebTokenError') {
      throw new ErrorHandler(401, 'Invalid access token.');
    } else {
      throw new ErrorHandler(500, 'Internal server error.');
    }
  }
});

export default verifyJWT;
