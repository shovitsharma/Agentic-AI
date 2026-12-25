import { ErrorHandler } from '../errors/ErrorHandler.js';

export default function whatsappWorkspace(req, _res, next) {
  req.workspaceId = req.user.workspaceId || req.user._id;
  // Older User documents inherited the schema's owner default even when they
  // were workspace members. Only the workspace owner may receive owner
  // privileges implicitly; members must have an explicit elevated role.
  const isOwner = String(req.user._id) === String(req.workspaceId);
  const storedRole = String(req.user.whatsappRole || '').trim();
  req.whatsappRole = isOwner ? 'owner' : (storedRole && storedRole !== 'owner' ? storedRole : 'agent');
  if (req.whatsappRole === 'read_only' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    throw new ErrorHandler(403, 'WhatsApp workspace access is read-only');
  }
  next();
}

export const requireWhatsAppRoles = (...allowed) => (req, _res, next) => {
  if (!allowed.includes(req.whatsappRole || 'owner')) throw new ErrorHandler(403, 'This WhatsApp action requires administrator access');
  next();
};
