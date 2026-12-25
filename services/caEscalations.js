// Escalation: overdue tasks and compliance deadlines go to the owner and the
// managers once, after the workspace's configured number of days.
import CaDeadline from '../models/CaDeadline.js';
import CaTask from '../models/CaTask.js';
import CaSettings from '../models/CaSettings.js';
import User from '../models/User.js';
import { notifyCa } from './caNotify.js';
import { auditCa } from './caAudit.js';

export const DEFAULT_ESCALATION_DAYS = 3;
export const MAX_ESCALATION_DAYS = 90;

export const normalizeEscalationDays = (value, fallback = DEFAULT_ESCALATION_DAYS) => {
  const days = Number(value);
  if (!Number.isFinite(days)) return fallback;
  return Math.min(MAX_ESCALATION_DAYS, Math.max(0, Math.trunc(days)));
};

export const escalationCutoff = (now = new Date(), days = DEFAULT_ESCALATION_DAYS) =>
  new Date(new Date(now).getTime() - normalizeEscalationDays(days) * 86_400_000);

const daysLate = (dueAt, now) =>
  Math.max(0, Math.floor((new Date(now).getTime() - new Date(dueAt).getTime()) / 86_400_000));

export const escalationMessage = ({ kind, row, now = new Date() }) => {
  const late = daysLate(row.dueAt, now);
  const age = late === 0 ? 'today' : `${late} day${late === 1 ? '' : 's'} late`;
  if (kind === 'task') return `Overdue task: ${row.title} · ${age}`;
  return `Overdue deadline: ${row.ruleName}${row.periodLabel ? ` (${row.periodLabel})` : ''} · ${age}`;
};

// Owner plus every admin and manager in the workspace.
const managerRecipients = async (owner) => {
  const rows = await User.find({ $or: [{ _id: owner }, { workspaceId: owner }], deletedAt: null })
    .select('_id caRole')
    .lean();
  return rows
    .filter((row) => String(row._id) === String(owner) || ['admin', 'manager'].includes(String(row.caRole)))
    .map((row) => row._id);
};

const auditEscalation = (owner, action, entity, entityId, metadata) =>
  auditCa({ caOwner: owner, user: null, ip: 'system', headers: {} }, action, entity, entityId, metadata);

const escalate = async ({ kind, row, recipients, now }) => {
  const type = kind === 'task' ? 'task.escalate' : 'deadline.escalate';
  let created = 0;
  let failed = false;
  for (const recipient of recipients) {
    const result = await notifyCa({
      owner: row.owner,
      recipient,
      client: row.client || null,
      type,
      message: escalationMessage({ kind, row, now }).slice(0, 200),
      link: kind === 'task' ? `/dashboard/ca/tasks?client=${row.client || ''}` : `/dashboard/ca/compliance?client=${row.client || ''}`,
      dedupeKey: `${kind}-escalate:${row._id}:${recipient}`,
    });
    if (result.created) created += 1;
    else if (result.skipped !== 'duplicate') failed = true;
  }
  // Anything that failed stays unclaimed so the next scan retries it; the
  // dedupe keys make sure a retry never repeats a message that went out.
  if (failed) return { claimed: false, created };
  return { claimed: true, created };
};

export const scanEscalations = async ({ now = new Date(), limit = 200 } = {}) => {
  const settings = await CaSettings.find({}).select('owner escalationAfterDays').lean();
  const daysByOwner = new Map(settings.map((row) => [String(row.owner), row.escalationAfterDays]));

  const deadlines = await CaDeadline.find({
    status: { $ne: 'completed' },
    escalatedAt: null,
    dueAt: { $ne: null },
  }).select('owner client ruleName periodLabel dueAt service').limit(limit).lean();

  const tasks = await CaTask.find({
    archivedAt: null,
    status: { $ne: 'done' },
    escalatedAt: null,
    dueAt: { $ne: null },
  }).select('owner client title dueAt assignee').limit(limit).lean();

  const recipientCache = new Map();
  const recipientsFor = async (owner) => {
    const key = String(owner);
    if (!recipientCache.has(key)) recipientCache.set(key, await managerRecipients(owner));
    return recipientCache.get(key);
  };

  let escalated = 0;
  let notifications = 0;

  for (const row of deadlines) {
    const cutoff = escalationCutoff(now, daysByOwner.get(String(row.owner)));
    if (new Date(row.dueAt) >= cutoff) continue;
    const recipients = await recipientsFor(row.owner);
    if (!recipients.length) continue;
    const outcome = await escalate({ kind: 'deadline', row, recipients, now });
    if (!outcome.claimed) continue;
    await CaDeadline.updateOne({ _id: row._id, escalatedAt: null }, { $set: { escalatedAt: now } });
    await auditEscalation(row.owner, 'deadline.escalate', 'deadline', row._id, {
      rule: row.ruleName,
      dueAt: row.dueAt,
      recipients: recipients.length,
    });
    escalated += 1;
    notifications += outcome.created;
  }

  for (const row of tasks) {
    const cutoff = escalationCutoff(now, daysByOwner.get(String(row.owner)));
    if (new Date(row.dueAt) >= cutoff) continue;
    const recipients = await recipientsFor(row.owner);
    if (!recipients.length) continue;
    const outcome = await escalate({ kind: 'task', row, recipients, now });
    if (!outcome.claimed) continue;
    await CaTask.updateOne({ _id: row._id, escalatedAt: null }, { $set: { escalatedAt: now } });
    await auditEscalation(row.owner, 'task.escalate', 'task', row._id, {
      title: row.title,
      dueAt: row.dueAt,
      recipients: recipients.length,
    });
    escalated += 1;
    notifications += outcome.created;
  }

  return { scanned: deadlines.length + tasks.length, escalated, notifications };
};
