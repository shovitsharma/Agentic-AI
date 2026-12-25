import CaDeadline from '../models/CaDeadline.js';
import CaClient from '../models/CaClient.js';
import { notifyCa } from './caNotify.js';
import { sendWorkflowEmail } from '../config/sendEmail.js';
import { dueDateForPeriod, parseFinancialYear, periodsForRule, ruleAppliesToPeriod } from './caCompliance.js';

export { DEADLINE_FILTER_STATUSES, DEADLINE_STATUSES, DEADLINE_STATUS_LABELS } from './caCompliance.js';

import { DEADLINE_STATUSES } from './caCompliance.js';

const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

// Past due and unfinished work reads as Overdue everywhere; the stored status
// stays as the team set it, so completing a late item does not rewrite history.
export const effectiveDeadlineStatus = (row, now = Date.now()) => {
  if (!row) return 'upcoming';
  if (row.status === 'completed') return 'completed';
  const due = row.dueAt ? new Date(row.dueAt).getTime() : null;
  if (due !== null && due < now) return 'overdue';
  return row.status || 'upcoming';
};

export const normalizeDeadlineStatus = (value) => {
  const status = String(value || '').trim().toLowerCase();
  if (!DEADLINE_STATUSES.includes(status)) return null;
  return status;
};

export const isTerminalStatus = (status) => status === 'completed';

const engagementForRule = (rule, engagements) =>
  engagements.find((engagement) => sameText(engagement.service, rule.service)) || null;

// A rule reaches a client through a matching engagement, or through the
// client's own service when no engagement carries that service.
export const ruleMatchesClient = (rule, client, engagements = []) => {
  if (!rule?.service) return false;
  if (engagementForRule(rule, engagements)) return true;
  const clientServices = [client?.serviceType, ...(client?.services || [])].filter(Boolean);
  return clientServices.some((service) => sameText(service, rule.service));
};

export const ruleAppliesToClient = (rule, client, engagements = []) => {
  if (!rule?.active) return false;
  return ruleMatchesClient(rule, client, engagements);
};

export const buildDeadlineDocs = ({ owner, client, engagements = [], rule, financialYear, actorId = null, now = null }) => {
  if (!parseFinancialYear(financialYear)) return [];
  const engagement = engagementForRule(rule, engagements);
  const assignedTo = engagement?.assignedEmployeeId || client?.assignedEmployeeId || null;
  const cfg = engagement?.filingConfig || {};

  let effectiveRule = rule;
  const ruleNameLower = String(rule.name || '').toLowerCase();
  if (cfg.gstr1Day && ruleNameLower.includes('gstr-1')) {
    effectiveRule = { ...rule, dueDateRule: { ...rule.dueDateRule, day: cfg.gstr1Day } };
  } else if (cfg.gstr3bDay && ruleNameLower.includes('gstr-3b')) {
    effectiveRule = { ...rule, dueDateRule: { ...rule.dueDateRule, day: cfg.gstr3bDay } };
  } else if (cfg.filingDay && rule.dueDateRule?.day) {
    effectiveRule = { ...rule, dueDateRule: { ...rule.dueDateRule, day: cfg.filingDay } };
  }

  const periods = periodsForRule(effectiveRule, financialYear)
    .filter((period) => ruleAppliesToPeriod(effectiveRule, period))
    .map((period) => ({ dueAt: dueDateForPeriod(effectiveRule, period, financialYear), period }))
    .filter((row) => row.dueAt)
    .filter((row) => !now || new Date(row.dueAt).getTime() >= new Date(now).getTime());

  return periods.map(({ dueAt, period }) => ({
    owner,
    client: client._id,
    engagement: engagement?._id || null,
    rule: rule._id,
    ruleName: rule.name,
    service: rule.service,
    frequency: rule.frequency,
    financialYear,
    periodKey: period.key,
    periodLabel: period.label,
    dueAt,
    status: 'upcoming',
    assignedTo,
    createdBy: actorId,
  }));
};

// Fills in only what is missing: existing deadlines for the same client, rule
// and period are skipped, and the unique index stops a race from doubling up.
export const generateDeadlines = async ({ owner, client, engagements = [], rules = [], financialYear, actorId = null, now = null }) => {
  const targetDocs = engagements
    .filter((engagement) => engagement?.filingConfig?.targetFilingDate)
    .map((engagement) => {
      const targetDate = new Date(engagement.filingConfig.targetFilingDate);
      if (Number.isNaN(targetDate.getTime())) return null;
      if (now && targetDate.getTime() < new Date(now).getTime()) return null;
      return {
        owner,
        client: client._id,
        engagement: engagement._id,
        rule: null,
        ruleName: `${engagement.service} Filing`,
        service: engagement.service,
        frequency: 'one_time',
        financialYear,
        periodKey: `${financialYear}:target:${engagement._id}`,
        periodLabel: 'Target Filing',
        dueAt: targetDate,
        status: 'upcoming',
        assignedTo: engagement.assignedEmployeeId || client?.assignedEmployeeId || null,
        createdBy: actorId,
      };
    })
    .filter(Boolean);

  const ruleDocs = rules.flatMap((rule) => buildDeadlineDocs({ owner, client, engagements, rule, financialYear, actorId, now }));
  const docs = [...ruleDocs, ...targetDocs];
  if (!docs.length) return { created: 0, skipped: 0, total: 0 };

  const existing = await CaDeadline.find({
    owner,
    client: client._id,
    $or: docs.map((doc) => ({ rule: doc.rule, periodKey: doc.periodKey })),
  }).select('rule periodKey').lean();

  const seen = new Set(existing.map((row) => `${row.rule}:${row.periodKey}`));
  const fresh = docs.filter((doc) => !seen.has(`${doc.rule}:${doc.periodKey}`));
  let created = 0;
  if (fresh.length) {
    try {
      const result = await CaDeadline.insertMany(fresh, { ordered: false });
      created = result.length;
    } catch (error) {
      const duplicates = (error.writeErrors || []).filter((row) => row.code === 11000).length;
      created = (error.insertedDocs?.length ?? fresh.length - (error.writeErrors?.length || 0));
      if (duplicates !== (error.writeErrors || []).length) throw error;
    }
  }

  return { created, skipped: docs.length - fresh.length, total: docs.length };
};

// Staff hear about a deadline a week out; the client gets a nudge three days
// out (or once it is overdue) so documents arrive in time to file.
export const STAFF_REMINDER_DAYS = 7;
export const CLIENT_REMINDER_DAYS = 3;

const duePhrase = (dueAt, now) => {
  const days = Math.ceil((new Date(dueAt).getTime() - now.getTime()) / 86_400_000);
  if (days <= 0) return 'is overdue';
  if (days === 1) return 'is due tomorrow';
  return `is due in ${days} days`;
};

export const deadlineReminderMessage = (row, now = new Date()) =>
  `${row.ruleName}${row.periodLabel ? ` (${row.periodLabel})` : ''} ${duePhrase(row.dueAt, now)}`;

export const deadlineReminderEmail = (row, client, now = new Date()) => {
  const due = new Date(row.dueAt).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });
  return {
    subject: `${row.ruleName} is due on ${due}`,
    text: `Hello ${client?.name || 'there'},\n\nA reminder from your CA firm: ${row.ruleName} for ${row.periodLabel || row.financialYear} is due on ${due}.\n\nPlease send anything still pending so the filing can be completed on time.\n\nThank you.`,
  };
};

export const scanDeadlineReminders = async ({
  now = new Date(),
  staffDays = STAFF_REMINDER_DAYS,
  clientDays = CLIENT_REMINDER_DAYS,
  limit = 200,
} = {}) => {
  const staffHorizon = new Date(now.getTime() + staffDays * 86_400_000);
  const clientHorizon = new Date(now.getTime() + clientDays * 86_400_000);

  const staffRows = await CaDeadline.find({
    status: { $ne: 'completed' },
    dueAt: { $lte: staffHorizon },
    remindedAt: null,
  }).select('owner client ruleName service dueAt periodLabel assignedTo financialYear').limit(limit).lean();

  const clientRows = await CaDeadline.find({
    status: { $ne: 'completed' },
    dueAt: { $lte: clientHorizon },
    clientRemindedAt: null,
  }).select('owner client ruleName service dueAt periodLabel financialYear').limit(limit).lean();

  const clientIds = [...new Set(clientRows.map((row) => String(row.client)))];
  const clients = clientIds.length
    ? await CaClient.find({ _id: { $in: clientIds } }).select('name email').lean()
    : [];
  const clientById = new Map(clients.map((client) => [String(client._id), client]));

  let notified = 0;
  for (const row of staffRows) {
    const result = await notifyCa({
      owner: row.owner,
      recipient: row.assignedTo || row.owner,
      client: row.client,
      type: 'deadline.reminder',
      message: deadlineReminderMessage(row, now).slice(0, 200),
      link: `/dashboard/ca/compliance?client=${row.client}`,
      dedupeKey: `deadline:${row._id}:${new Date(row.dueAt).toISOString()}`,
    });
    // Leave failed notifications retryable; duplicates are already recorded.
    if (!result.created && result.skipped !== 'duplicate') continue;
    await CaDeadline.updateOne({ _id: row._id, remindedAt: null }, { $set: { remindedAt: now } });
    if (result.created) notified += 1;
  }

  let emailed = 0;
  let skippedEmail = 0;
  for (const row of clientRows) {
    const client = clientById.get(String(row.client));
    if (!client?.email) { skippedEmail += 1; continue; }
    const mail = await sendWorkflowEmail({ to: client.email, ...deadlineReminderEmail(row, client, now) });
    if (!mail?.sent) { skippedEmail += 1; continue; }
    await CaDeadline.updateOne({ _id: row._id, clientRemindedAt: null }, { $set: { clientRemindedAt: now } });
    emailed += 1;
  }

  return { staffDue: staffRows.length, notified, clientDue: clientRows.length, emailed, skippedEmail };
};
