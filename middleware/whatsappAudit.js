import WhatsAppAuditEvent from '../models/WhatsAppAuditEvent.js';

const ACTIONS = [
  ['/onboarding', 'connection'], ['/profile', 'business_profile'], ['/numbers/', 'phone_settings'],
  ['/contacts', 'contacts'], ['/chats', 'inbox'], ['/messages', 'messages'], ['/bulk-messages', 'bulk_message'],
  ['/templates', 'templates'], ['/campaigns', 'campaigns'], ['/groups', 'groups'], ['/tags', 'tags'],
  ['/automations', 'automations'], ['/flows', 'flows'], ['/ai-bot', 'ai_assistant'], ['/commerce', 'commerce'],
];

const actionFor = (path) => ACTIONS.find(([prefix]) => path.includes(prefix))?.[1] || 'whatsapp';

export default function whatsappAudit(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const startedAt = Date.now();
  res.once('finish', () => {
    const actor = req.actor?._id || req.user?._id || null;
    const workspace = req.workspaceId || req.user?.workspaceId || actor;
    if (!workspace) return;
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    WhatsAppAuditEvent.create({
      workspaceId: workspace, actorId: actor, action: actionFor(req.path), method: req.method,
      path: req.path, statusCode: res.statusCode, ip: forwarded || req.ip || '',
      userAgent: String(req.headers['user-agent'] || '').slice(0, 500),
      metadata: { durationMs: Date.now() - startedAt },
    }).catch((error) => console.error('[WhatsApp] audit event failed:', error.message));
  });
  next();
}
