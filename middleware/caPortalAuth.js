import { ErrorHandler } from '../errors/ErrorHandler.js';
import { isOriginAllowed } from '../config/env.js';
import { PORTAL_COOKIE, findActivePortalSession } from '../services/caPortalAuth.js';

export default async function caPortalAuth(req, _res, next) {
  try {
    const origin = req.get('origin');
    if (origin && !isOriginAllowed(origin)) throw new ErrorHandler(403, 'Portal requests must come from an approved site');
    const principal = await findActivePortalSession(req.cookies?.[PORTAL_COOKIE]);
    if (!principal) throw new ErrorHandler(401, 'Client portal session has expired or was revoked');
    req.caPortal = principal;
    next();
  } catch (error) {
    next(error);
  }
}
