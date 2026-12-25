import mongoose from 'mongoose';
import User from '../models/User.js';
import ImpersonationSession from '../models/ImpersonationSession.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { deleteCached } from '../config/cached.js';
import { closeImpersonationSockets } from '../config/websocket.js';
import {
  IMPERSONATION_COOKIE, assertAllowedOrigin, auditImpersonation,
  clearImpersonationCookie, hashToken, impersonationCookieOptions,
  newSessionToken, revokeSession,
  impersonationEnabled,
} from '../services/impersonation.js';

const ownerFilter = { role: 'user', deletedAt: null, $or: [{ workspaceId: null }, { $expr: { $eq: ['$workspaceId', '$_id'] } }] };

// Stamp a workspace dark: owner + sub-accounts lose sign-in, sessions and
// impersonation immediately. Data rows are untouched (soft delete).
const deactivateWorkspace = async (ownerId, actorId) => {
  const now = new Date();
  const ids = [new mongoose.Types.ObjectId(ownerId)];
  const subs = await User.find({ workspaceId: ownerId, deletedAt: null }).select('_id').lean();
  for (const s of subs) ids.push(s._id);
  await User.updateMany(
    { _id: { $in: ids } },
    { $set: { deletedAt: now, deletedBy: actorId }, $unset: { refreshToken: 1 } },
  );
  for (const id of ids) {
    try { await deleteCached(`user:${String(id)}`); } catch { /* cache best-effort */ }
  }
  return ids.length;
};

async function requireSuperAdmin(req) {
  if (!impersonationEnabled()) throw new ErrorHandler(503, 'Super admin access is temporarily unavailable');
  if (req.isServiceCall) throw new ErrorHandler(403, 'Browser super admin access is required');
  const actor = await User.findById(req.actor?._id).select('+refreshToken');
  if (!actor || actor.role !== 'super_admin') throw new ErrorHandler(403, 'Super admin access required');
  return actor;
}

export async function listTenants(req, res) {
  await requireSuperAdmin(req);
  const search = String(req.query.search || '').trim().slice(0, 80);
  const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const searchOr = search
    ? [{ name: { $regex: escaped, $options: 'i' } }, { email: { $regex: escaped, $options: 'i' } }, { businessName: { $regex: escaped, $options: 'i' } }]
    : null;
  const match = {
    ...ownerFilter,
    ...(searchOr ? { $and: [{ $or: ownerFilter.$or }, { $or: searchOr }] } : {}),
  };
  // Page-based mode for the Clients table; cursor mode kept for the switcher.
  // ?scope=all lifts the owners-only filter (staff + team included).
  // ?scope=deleted shows deactivated accounts for restore.
  if (req.query.page !== undefined) {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const scope = String(req.query.scope || '');
    const deletedMatch = { deletedAt: { $ne: null }, ...(searchOr ? { $or: searchOr } : {}) };
    const pageMatch = scope === 'deleted'
      ? deletedMatch
      : scope === 'all'
        ? { deletedAt: null, ...(searchOr ? { $or: searchOr } : {}) }
        : match;
    const [rows, total] = await Promise.all([
      User.find(pageMatch).select('_id name email businessName role workspaceId deletedAt createdAt').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      User.countDocuments(pageMatch),
    ]);
    res.set('Cache-Control', 'no-store').json({
      success: true, data: rows, page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)),
    });
    return;
  }
  const cursor = String(req.query.cursor || '');
  if (cursor && !mongoose.isValidObjectId(cursor)) throw new ErrorHandler(400, 'Invalid cursor');
  const filter = { ...match, ...(cursor ? { _id: { $gt: cursor } } : {}) };
  const rows = await User.find(filter).select('_id name email businessName createdAt').sort({ _id: 1 }).limit(21).lean();
  const more = rows.length > 20;
  const tenants = rows.slice(0, 20);
  res.set('Cache-Control', 'no-store').json({ success: true, data: tenants, nextCursor: more ? String(tenants.at(-1)._id) : null });
}

// Super-admin creates a client login (workspace owner). Password is hashed
// by the User pre-save hook; the response never contains secrets.
export async function createTenant(req, res) {
  await requireSuperAdmin(req);
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const email = String(req.body?.email || '').toLowerCase().trim();
  const password = String(req.body?.password || '');
  const businessName = String(req.body?.businessName || '').trim().slice(0, 120);
  if (!name) throw new ErrorHandler(400, 'Client name is required');
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ErrorHandler(400, 'A valid email is required');
  if (!password || password.length < 8) throw new ErrorHandler(400, 'Password must be at least 8 characters');
  if (await User.exists({ email })) throw new ErrorHandler(409, `An account with email ${email} already exists`);
  const clash = await User.findOne({ email }).select('_id deletedAt');
  if (clash) {
    throw new ErrorHandler(409, clash.deletedAt
      ? 'This email belongs to a deactivated account — restore it from the Deleted view'
      : `An account with email ${email} already exists`);
  }
  const tenant = await User.create({ email, name, password, businessName, role: 'user' });
  res.status(201).set('Cache-Control', 'no-store').json({
    success: true,
    data: { _id: tenant._id, name: tenant.name, email: tenant.email, businessName: tenant.businessName || '', createdAt: tenant.createdAt },
  });
}

// Super-admin deactivates a client workspace: the login plus its sub-accounts
// go dark immediately (soft delete — every data row stays in place).
// Guarded: never staff accounts.
export async function deleteTenant(req, res) {
  await requireSuperAdmin(req);
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid client id');
  const tenant = await User.findById(id).select('_id name email role deletedAt');
  if (!tenant) throw new ErrorHandler(404, 'Client not found');
  if (tenant.role !== 'user') throw new ErrorHandler(403, 'Only client workspaces can be deactivated here');
  if (tenant.deletedAt) throw new ErrorHandler(409, 'This client is already deactivated');
  const deactivated = await deactivateWorkspace(tenant._id, req.actor._id);
  res.set('Cache-Control', 'no-store').json({ success: true, data: { deleted: true, deactivated } });
}

export async function restoreTenant(req, res) {
  await requireSuperAdmin(req);
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid client id');
  const tenant = await User.findById(id).select('_id role deletedAt');
  if (!tenant) throw new ErrorHandler(404, 'Client not found');
  if (!tenant.deletedAt) throw new ErrorHandler(409, 'This client is already active');
  await User.updateMany(
    { $or: [{ _id: tenant._id }, { workspaceId: tenant._id }] },
    { $unset: { deletedAt: 1, deletedBy: 1 } },
  );
  try { await deleteCached(`user:${String(tenant._id)}`); } catch { /* cache best-effort */ }
  res.set('Cache-Control', 'no-store').json({ success: true, data: { restored: true } });
}

export async function startImpersonation(req, res) {
  assertAllowedOrigin(req);
  const actor = await requireSuperAdmin(req);
  const tenantId = String(req.body?.tenantId || '');
  if (!mongoose.isValidObjectId(tenantId)) {
    throw new ErrorHandler(400, 'Choose a valid customer account');
  }
  const refresh = req.cookies?.RefreshToken;
  if (!refresh || refresh !== actor.refreshToken) throw new ErrorHandler(401, 'Please sign in again');
  const now = new Date();
  const oldToken = req.cookies?.[IMPERSONATION_COOKIE];
  const existing = oldToken && await ImpersonationSession.findOne({
    tokenHash: hashToken(oldToken), actorId: actor._id, loginHash: hashToken(refresh),
    revokedAt: null, expiresAt: { $gt: now }, lastSeenAt: { $gt: new Date(now.getTime() - 30 * 60_000) },
  }).lean();
  const existingTenant = existing && await User.exists({ _id: existing.tenantId, ...ownerFilter });
  const tenant = await User.findOne({ _id: tenantId, ...ownerFilter }).select('_id name email businessName').lean();
  if (!tenant) throw new ErrorHandler(404, 'Customer account not found');

  const audit = await auditImpersonation(req, { action: 'start', tenantId: tenant._id });
  const rawToken = newSessionToken();
  const reauthenticatedAt = existingTenant ? (existing.reauthenticatedAt || existing.createdAt) : now;
  const session = await ImpersonationSession.create({
    tokenHash: hashToken(rawToken), actorId: actor._id, tenantId: tenant._id,
    loginHash: hashToken(refresh), lastSeenAt: now, reauthenticatedAt,
    expiresAt: new Date(new Date(reauthenticatedAt).getTime() + 2 * 60 * 60 * 1000),
  });
  await ImpersonationSession.updateMany({ actorId: actor._id, _id: { $ne: session._id }, revokedAt: null }, { $set: { revokedAt: now } });
  closeImpersonationSockets(actor._id);
  res.cookie(IMPERSONATION_COOKIE, rawToken, impersonationCookieOptions());
  await audit.updateOne({ $set: { sessionId: session._id, statusCode: 200 } });
  res.set('Cache-Control', 'no-store').json({ success: true, data: { tenant, expiresAt: session.expiresAt } });
}

export async function stopImpersonation(req, res) {
  assertAllowedOrigin(req);
  await requireSuperAdmin(req);
  const rawToken = req.cookies?.[IMPERSONATION_COOKIE];
  const session = rawToken && await ImpersonationSession.findOne({ tokenHash: hashToken(rawToken), actorId: req.actor._id }).lean();
  if (session) {
    const audit = await auditImpersonation(req, { action: 'stop', tenantId: session.tenantId, sessionId: session._id });
    await revokeSession(rawToken);
    await audit.updateOne({ $set: { statusCode: 200 } });
    closeImpersonationSockets(req.actor._id);
  }
  clearImpersonationCookie(res);
  res.set('Cache-Control', 'no-store').json({ success: true });
}
