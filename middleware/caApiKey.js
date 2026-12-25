import crypto from 'node:crypto';
import CaApiKey from '../models/CaApiKey.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';

export default async function caApiKey(req, _res, next) {
  try {
    const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token.startsWith('ca_live_') || token.length > 160) throw new ErrorHandler(401, 'A valid CA API key is required');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const key = await CaApiKey.findOne({ tokenHash, revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).lean();
    if (!key) throw new ErrorHandler(401, 'A valid CA API key is required');
    req.caApiKey = key;
    void CaApiKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date() } }).catch(() => {});
    next();
  } catch (error) { next(error); }
}

export const requireCaApiScope = (scope) => (req, _res, next) => {
  if (!req.caApiKey?.scopes?.includes(scope)) return next(new ErrorHandler(403, `API key needs the ${scope} permission`));
  next();
};
