import { ErrorHandler } from '../errors/ErrorHandler.js';
import verifyJWT from './verifyJWT.js';

// Gates cross-user destructive ops (queue wipes, forced processing).
// Runs after verifyJWT so req.user is always populated.
const requireAdmin = (req, res, next) => {
  if (!req.user || !['admin', 'super_admin'].includes(req.user.role)) {
    return next(new ErrorHandler(403, 'Admin access required.'));
  }
  return next();
};

export default [verifyJWT, requireAdmin];
