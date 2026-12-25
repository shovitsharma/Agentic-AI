import crypto from 'node:crypto';
import User from '../models/User.js';
import CaClient from '../models/CaClient.js';
import CaPortalSession from '../models/CaPortalSession.js';
import { sendCaPortalMagicLink } from '../config/sendEmail.js';

export const PORTAL_COOKIE = 'ca_portal_session';
export const PORTAL_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const PORTAL_LINK_MS = 15 * 60 * 1000;
export const normalizePortalEmail = (value) => String(value || '').trim().toLowerCase().slice(0, 200);
export const hashPortalToken = (token) => crypto.createHash('sha256').update(String(token || '')).digest('hex');
export const portalToken = () => crypto.randomBytes(32).toString('base64url');

export const requestPortalMagicLink = async ({ workspaceEmail, clientEmail, frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000', ip = '', userAgent = '', sendEmail = sendCaPortalMagicLink }) => {
  const firmEmail = normalizePortalEmail(workspaceEmail);
  const recipientEmail = normalizePortalEmail(clientEmail);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(firmEmail) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) return { accepted: true };
  const owner = await User.findOne({ email: firmEmail, deletedAt: null }).select('_id').lean();
  if (!owner) return { accepted: true };
  const clients = await CaClient.find({ owner: owner._id, email: recipientEmail, archivedAt: null }).select('_id name email').limit(2).lean();
  // Require a single match so an email shared by two client records cannot
  // silently select the wrong person's tax records.
  if (clients.length !== 1) return { accepted: true };
  const client = clients[0];
  const rawToken = portalToken();
  const expiresAt = new Date(Date.now() + PORTAL_LINK_MS);
  await CaPortalSession.create({ owner: owner._id, client: client._id, tokenHash: hashPortalToken(rawToken), type: 'magic_link', expiresAt, requestIp: String(ip).slice(0, 80), userAgent: String(userAgent).slice(0, 300) });
  const baseUrl = String(frontendUrl).split(',')[0].trim().replace(/\/$/, '');
  try {
    const result = await sendEmail({ to: client.email, name: client.name, link: `${baseUrl}/portal/verify/${encodeURIComponent(rawToken)}`, expiresMinutes: PORTAL_LINK_MS / 60_000 });
    if (!result?.sent) await CaPortalSession.updateOne({ tokenHash: hashPortalToken(rawToken), type: 'magic_link' }, { $set: { revokedAt: new Date() } });
  } catch {
    await CaPortalSession.updateOne({ tokenHash: hashPortalToken(rawToken), type: 'magic_link' }, { $set: { revokedAt: new Date() } });
  }
  return { accepted: true };
};

export const exchangePortalMagicLink = async ({ token, ip = '', userAgent = '', now = new Date() }) => {
  if (!token || String(token).length > 128) return null;
  const sessionToken = portalToken();
  const session = await CaPortalSession.findOneAndUpdate({ tokenHash: hashPortalToken(token), type: 'magic_link', revokedAt: null, expiresAt: { $gt: now } }, {
    $set: { tokenHash: hashPortalToken(sessionToken), type: 'session', expiresAt: new Date(now.getTime() + PORTAL_SESSION_MS), lastSeenAt: now, requestIp: String(ip).slice(0, 80), userAgent: String(userAgent).slice(0, 300) },
  }, { new: true }).select('+tokenHash');
  if (!session) return null;
  const client = await CaClient.findOne({ _id: session.client, owner: session.owner, archivedAt: null }).select('name email phone profile').lean();
  if (!client) {
    await CaPortalSession.updateOne({ _id: session._id }, { $set: { revokedAt: now } });
    return null;
  }
  return { session, sessionToken, client };
};

export const findActivePortalSession = async (token, now = new Date()) => {
  if (!token || String(token).length > 128) return null;
  const session = await CaPortalSession.findOne({ tokenHash: hashPortalToken(token), type: 'session', revokedAt: null, expiresAt: { $gt: now } });
  if (!session) return null;
  const client = await CaClient.findOne({ _id: session.client, owner: session.owner, archivedAt: null }).select('_id').lean();
  if (!client) {
    await CaPortalSession.updateOne({ _id: session._id }, { $set: { revokedAt: now } });
    return null;
  }
  await CaPortalSession.updateOne({ _id: session._id }, { $set: { lastSeenAt: now } });
  return { owner: session.owner, client: session.client, sessionId: session._id, expiresAt: session.expiresAt };
};

export const portalClientIdAllowed = ({ principal, clientId = '' }) => Boolean(principal?.client) && (!clientId || String(clientId) === String(principal.client));

export const getScopedPortalClient = async ({ principal, clientId = '' }) => {
  if (!portalClientIdAllowed({ principal, clientId })) return null;
  return CaClient.findOne({ _id: principal.client, owner: principal.owner, archivedAt: null });
};

export const listPortalSessions = async ({ principal, currentSessionId, now = new Date() }) => CaPortalSession.find({ owner: principal.owner, client: principal.client, type: 'session', revokedAt: null, expiresAt: { $gt: now } })
  .select('createdAt lastSeenAt expiresAt userAgent')
  .sort({ createdAt: -1 })
  .lean()
  .then((sessions) => sessions.map((session) => ({ ...session, current: String(session._id) === String(currentSessionId) })));

export const revokePortalSession = async ({ principal, sessionId, now = new Date() }) => {
  const result = await CaPortalSession.updateOne({ _id: sessionId, owner: principal.owner, client: principal.client, type: 'session', revokedAt: null }, { $set: { revokedAt: now } });
  return result.modifiedCount > 0;
};

export const revokeCurrentPortalSession = async ({ principal, now = new Date() }) => revokePortalSession({ principal, sessionId: principal.sessionId, now });
