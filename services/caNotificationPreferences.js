export const CA_NOTIFICATION_TYPES = [
  'client.assign', 'document.upload', 'document.verify', 'document.reject',
  'task.assign', 'task.due', 'lead.assign', 'workflow', 'deadline.reminder',
  'deadline.escalate', 'task.escalate',
];

export const normalizeNotificationEvents = (input) => {
  if (!Array.isArray(input)) return { ok: false, error: 'Notification preferences must be a list' };
  if (input.length > CA_NOTIFICATION_TYPES.length) return { ok: false, error: 'Too many notification preferences' };
  const seen = new Set();
  const events = [];
  for (const row of input) {
    const type = String(row?.type || '').trim();
    if (!CA_NOTIFICATION_TYPES.includes(type)) return { ok: false, error: `Unknown notification type: ${type || 'empty'}` };
    if (seen.has(type)) return { ok: false, error: `Duplicate notification type: ${type}` };
    if (typeof row.inApp !== 'boolean' || typeof row.email !== 'boolean' || (row.push !== undefined && typeof row.push !== 'boolean')) return { ok: false, error: `Choose in-app, email, and push settings for ${type}` };
    seen.add(type);
    events.push({ type, inApp: row.inApp, email: row.email, push: row.push === true });
  }
  const normalized = new Map(events.map((row) => [row.type, row]));
  return {
    ok: true,
    events: CA_NOTIFICATION_TYPES.map((type) => normalized.get(type) || { type, inApp: true, email: false, push: false }),
  };
};

export const channelsForNotification = (events, type) => {
  const row = Array.isArray(events) ? events.find((item) => item.type === type) : null;
  return row ? { inApp: row.inApp !== false, email: row.email === true, push: row.push === true } : { inApp: true, email: false, push: false };
};
