import mongoose from 'mongoose';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { isDeployedEnv } from '../config/env.js';
import {
  PORTAL_COOKIE,
  PORTAL_SESSION_MS,
  exchangePortalMagicLink,
  getScopedPortalClient,
  listPortalSessions,
  requestPortalMagicLink,
  revokeCurrentPortalSession,
  revokePortalSession,
} from '../services/caPortalAuth.js';

const cookieOptions = () => ({ httpOnly: true, secure: isDeployedEnv(), sameSite: isDeployedEnv() ? 'none' : 'lax', path: '/api/ca-portal' });

export const requestPortalLink = async (req, res) => {
  await requestPortalMagicLink({ workspaceEmail: req.body?.workspaceEmail, clientEmail: req.body?.clientEmail, ip: req.ip, userAgent: req.get('user-agent') || '' });
  // Keep the response identical whether the workspace/client pair exists.
  res.status(202).json({ success: true, message: 'If those details match a client account, a sign-in link will arrive shortly.' });
};

export const verifyPortalLink = async (req, res) => {
  const result = await exchangePortalMagicLink({ token: req.body?.token, ip: req.ip, userAgent: req.get('user-agent') || '' });
  if (!result) throw new ErrorHandler(401, 'This sign-in link is invalid, expired, or already used');
  res.cookie(PORTAL_COOKIE, result.sessionToken, { ...cookieOptions(), maxAge: PORTAL_SESSION_MS });
  res.json({ success: true, data: { client: result.client, expiresAt: result.session.expiresAt } });
};

export const getPortalMe = async (req, res) => {
  const client = await getScopedPortalClient({ principal: req.caPortal });
  if (!client) throw new ErrorHandler(401, 'Client portal session is no longer active');
  res.json({ success: true, data: { client: { _id: client._id, name: client.name, email: client.email, phone: client.phone, profile: client.profile } } });
};

export const logoutPortal = async (req, res) => {
  await revokeCurrentPortalSession({ principal: req.caPortal });
  res.clearCookie(PORTAL_COOKIE, cookieOptions());
  res.json({ success: true });
};

export const listMyPortalSessions = async (req, res) => {
  const sessions = await listPortalSessions({ principal: req.caPortal, currentSessionId: req.caPortal.sessionId });
  res.json({ success: true, data: { sessions } });
};

export const revokeMyPortalSession = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid session ID');
  const revoked = await revokePortalSession({ principal: req.caPortal, sessionId: req.params.id });
  if (!revoked) throw new ErrorHandler(404, 'Portal session not found');
  if (String(req.params.id) === String(req.caPortal.sessionId)) res.clearCookie(PORTAL_COOKIE, cookieOptions());
  res.json({ success: true, data: { revoked: true } });
};
