import crypto from 'node:crypto';
import User from '../models/User.js';
import ImpersonationSession from '../models/ImpersonationSession.js';
import ImpersonationAudit from '../models/ImpersonationAudit.js';
import { getCookieOptions } from '../config/constants.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';

export const IMPERSONATION_COOKIE = 'ImpersonationSession';
export const impersonationEnabled = () => process.env.SUPER_ADMIN_ACCESS_ENABLED !== 'false';
export const hashToken = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const newSessionToken = () => crypto.randomBytes(32).toString('base64url');
export const impersonationCookieOptions = () => ({ ...getCookieOptions(), maxAge: 2 * 60 * 60 * 1000 });

export function clearImpersonationCookie(res) {
  res.clearCookie(IMPERSONATION_COOKIE, { ...getCookieOptions(), maxAge: 0 });
}

export function assertAllowedOrigin(req) {
  const allowed = String(process.env.FRONTEND_URL || '').split(',').map((url) => url.trim().replace(/\/$/, '')).filter(Boolean);
  const origin = String(req.headers.origin || '').replace(/\/$/, '');
  if (!origin || !allowed.includes(origin)) throw new ErrorHandler(403, 'Request origin is not allowed');
}

export function auditImpersonation(req, fields) {
  return ImpersonationAudit.create({
    actorId: req.actor?._id,
    tenantId: fields.tenantId || req.impersonation?.tenantId,
    sessionId: fields.sessionId || req.impersonation?._id,
    action: fields.action,
    method: fields.method || req.method,
    path: fields.path || req.originalUrl?.split('?')[0],
    statusCode: fields.statusCode,
    reason: fields.reason,
    ip: req.ip,
    userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
  });
}

export async function revokeSession(rawToken) {
  if (!rawToken) return;
  await ImpersonationSession.updateOne({ tokenHash: hashToken(rawToken), revokedAt: null }, { $set: { revokedAt: new Date() } });
}

export async function resolveImpersonation(req, res) {
  const rawToken = req.cookies?.[IMPERSONATION_COOKIE];
  if (!rawToken) return null;
  if (!impersonationEnabled()) {
    clearImpersonationCookie(res);
    await revokeSession(rawToken);
    throw new ErrorHandler(401, 'Super admin access has expired. Return to your account and try again.');
  }
  const now = new Date();
  const session = await ImpersonationSession.findOne({ tokenHash: hashToken(rawToken), revokedAt: null, expiresAt: { $gt: now } }).lean();
  const refresh = req.cookies?.RefreshToken;
  const actor = session && await User.findById(session.actorId).select('+refreshToken').lean();
  const validActor = actor && actor.role === 'super_admin' && String(actor._id) === String(req.actor._id)
    && refresh && actor.refreshToken === refresh && session.loginHash === hashToken(refresh);
  const validIdle = session && now.getTime() - new Date(session.lastSeenAt).getTime() < 30 * 60 * 1000;
  const tenant = validActor && validIdle && await User.findOne({ _id: session.tenantId, role: 'user', $or: [{ workspaceId: null }, { workspaceId: session.tenantId }] }).lean();
  if (!session || !validActor || !validIdle || !tenant) {
    clearImpersonationCookie(res);
    if (session) await revokeSession(rawToken);
    throw new ErrorHandler(401, 'Super admin access has expired. Return to your account and try again.');
  }

  if (now.getTime() - new Date(session.lastSeenAt).getTime() > 60_000) {
    await ImpersonationSession.updateOne({ _id: session._id, revokedAt: null }, { $set: { lastSeenAt: now } });
  }
  req.impersonation = session;
  req.actor = actor;
  req.user = tenant;
  req.tenantId = tenant._id;
  res.set?.('Cache-Control', 'private, no-store');
  if (req.method === 'GET' && /^\/api\/inbound-configurations\/(resume-inbound-trunks|delete-inbound-dispatch)(\?|$)/.test(req.originalUrl || '')) {
    throw new ErrorHandler(405, 'Use the supported account action');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    assertAllowedOrigin(req);
    // Persist the actor and target before allowing the write. An audit outage
    // must not permit an unattributed payment, message, call, or deletion.
    const event = await auditImpersonation(req, { action: 'tenant_action' });
    res.once('finish', () => {
      ImpersonationAudit.updateOne({ _id: event._id }, { $set: { statusCode: res.statusCode } })
        .catch((error) => console.error('[impersonation] audit completion failed:', error.message));
    });
  }
  return session;
}
