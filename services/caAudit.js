// Append-only audit trail for sensitive CA workspace actions. Audit failures
// are logged but never block the user's action.
import CaAuditLog from '../models/CaAuditLog.js';

export const auditCa = async (req, action, entity, entityId = '', metadata = {}) => {
  try {
    await CaAuditLog.create({
      owner: req.caOwner,
      actor: req.user?._id || null,
      actorName: String(req.user?.name || req.user?.email || 'system').slice(0, 120),
      action: String(action || '').slice(0, 60),
      entity: String(entity || '').slice(0, 40),
      entityId: String(entityId || '').slice(0, 80),
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      ip: String(req.ip || '').slice(0, 80),
      userAgent: String(req.headers?.['user-agent'] || '').slice(0, 300),
    });
  } catch (error) {
    console.error('[CA] audit write failed:', error.message);
  }
};
