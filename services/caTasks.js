// Task rules: validation stays pure so it can be unit tested, and the due scan
// reuses the same in-app notification helper as the document workflow.
import CaTask from '../models/CaTask.js';
import CaDeadline from '../models/CaDeadline.js';
import CaSettings from '../models/CaSettings.js';
import { resolveTaskSteps } from './caCore.js';
import { notifyCa } from './caNotify.js';

export const TASK_STATUSES = ['open', 'in_progress', 'done'];
export const TASK_PRIORITIES = ['low', 'medium', 'high'];
export const TASK_DUE_BUCKETS = ['overdue', 'today', 'week', 'later', 'none'];

const text = (value, max) => String(value ?? '').trim().slice(0, max);

export const normalizeTaskInput = (input = {}) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: 'Task must be an object.' };

  const title = text(input.title, 160);
  if (input.title !== undefined && !title) return { ok: false, error: 'Give the task a title.' };

  const task = {};
  if (title) task.title = title;
  if (input.notes !== undefined) task.notes = text(input.notes, 2000);

  if (input.priority !== undefined) {
    const priority = text(input.priority, 10).toLowerCase();
    if (!TASK_PRIORITIES.includes(priority)) return { ok: false, error: 'Priority must be low, medium, or high.' };
    task.priority = priority;
  }
  if (input.status !== undefined) {
    const status = text(input.status, 15).toLowerCase();
    if (!TASK_STATUSES.includes(status)) return { ok: false, error: 'Status must be open, in progress, or done.' };
    task.status = status;
  }
  if (input.dueAt !== undefined) {
    if (input.dueAt === null || input.dueAt === '') task.dueAt = null;
    else {
      const dueAt = new Date(input.dueAt);
      if (Number.isNaN(dueAt.getTime())) return { ok: false, error: 'Due date is not a valid date.' };
      task.dueAt = dueAt;
    }
  }
  if (input.checklist !== undefined) {
    if (!Array.isArray(input.checklist)) return { ok: false, error: 'Checklist must be a list.' };
    const rows = input.checklist.slice(0, 20).map((row) => ({ text: text(row?.text, 160), done: Boolean(row?.done) })).filter((row) => row.text);
    if (rows.length !== input.checklist.length) return { ok: false, error: 'Checklist items cannot be empty.' };
    task.checklist = rows;
  }
  return { ok: true, task };
};

/** Bucket a due date relative to now, in the workspace's day boundary. */
export const dueBucket = (dueAt, now = new Date()) => {
  if (!dueAt) return 'none';
  const due = new Date(dueAt).getTime();
  if (Number.isNaN(due)) return 'none';
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (due < now.getTime()) return 'overdue';
  if (due < startOfToday.getTime() + 24 * 3600_000) return 'today';
  if (due < startOfToday.getTime() + 7 * 24 * 3600_000) return 'week';
  return 'later';
};

/**
 * Notify assignees about tasks coming due in the next 24 hours. Each task is
 * notified once; re-running the scan skips everything already handled.
 */
export const scanDueTaskNotifications = async ({ now = new Date(), horizonHours = 24, limit = 500 } = {}) => {
  const horizon = new Date(now.getTime() + horizonHours * 3600_000);
  const due = await CaTask.find({
    archivedAt: null,
    status: { $ne: 'done' },
    assignee: { $ne: null },
    dueAt: { $ne: null, $lte: horizon },
    notifiedAt: null,
  }).select('owner client engagementId assignee title dueAt').limit(limit).lean();

  let notified = 0;
  for (const task of due) {
    const result = await notifyCa({
      owner: task.owner,
      recipient: task.assignee,
      actor: null,
      client: task.client,
      engagementId: task.engagementId,
      type: 'task.due',
      message: `Task due: ${task.title}`,
      link: `/dashboard/ca/tasks?client=${task.client || ''}`,
      dedupeKey: `task-due:${task._id}:${new Date(task.dueAt).toISOString()}`,
    });
    // Leave failed notifications retryable; duplicates are already recorded.
    if (!result.created && result.skipped !== 'duplicate') continue;
    await CaTask.updateOne({ _id: task._id, notifiedAt: null }, { $set: { notifiedAt: new Date() } });
    if (result.created) notified += 1;
  }
  return { due: due.length, notified };
};

/**
 * Scan for upcoming statutory/target filing deadlines due within 10 days,
 * automatically create a filing task on the task board, and send in-app web
 * reminders to both the assigned employee and workspace admin.
 */
export const scanAndCreateFilingTasks = async ({
  now = new Date(),
  daysAhead = 10,
  limit = 500,
  owner = null,
  clientId = null,
} = {}) => {
  const horizon = new Date(now.getTime() + daysAhead * 86_400_000);

  const query = {
    status: { $ne: 'completed' },
    dueAt: { $gte: now, $lte: horizon },
    taskCreated10dAt: null,
  };
  if (owner) query.owner = owner;
  if (clientId) query.client = clientId;

  const deadlines = await CaDeadline.find(query)
    .populate('client', 'name branchId assignedEmployeeId email phone')
    .limit(limit);

  let tasksCreated = 0;
  let notificationsSent = 0;
  const serviceCache = new Map();

  const stepsFor = async (owner, service) => {
    const key = String(owner);
    if (!serviceCache.has(key)) {
      const settings = await CaSettings.findOne({ owner }).select('serviceTypes').lean().catch(() => null);
      serviceCache.set(key, settings?.serviceTypes || []);
    }
    return resolveTaskSteps(service, serviceCache.get(key)).map((text) => ({ text, done: false }));
  };

  for (const deadline of deadlines) {
    // Idempotency: verify if a task is already linked or existing
    const existingTask = await CaTask.findOne({ deadline: deadline._id, archivedAt: null }).select('_id').lean();
    if (existingTask) {
      await CaDeadline.updateOne({ _id: deadline._id }, { $set: { taskId: existingTask._id, taskCreated10dAt: now } });
      continue;
    }

    const client = deadline.client;
    const clientName = client?.name || 'Client';
    const periodLabel = deadline.periodLabel ? ` (${deadline.periodLabel})` : '';
    const dueStr = new Date(deadline.dueAt).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });

    const assignee = deadline.assignedTo || client?.assignedEmployeeId || deadline.owner;

    const task = await CaTask.create({
      owner: deadline.owner,
      branchId: client?.branchId || null,
      client: deadline.client?._id || deadline.client,
      engagementId: deadline.engagement || null,
      deadline: deadline._id,
      autoGenerated: true,
      title: `File ${deadline.ruleName} for ${clientName}${periodLabel}`,
      notes: `Automated filing task created 10 days before statutory/target filing due date (${dueStr}).`,
      priority: 'high',
      dueAt: deadline.dueAt,
      status: 'open',
      assignee,
      checklist: await stepsFor(deadline.owner, deadline.service),
      createdBy: deadline.owner,
    });

    tasksCreated += 1;

    await CaDeadline.updateOne(
      { _id: deadline._id },
      { $set: { taskId: task._id, taskCreated10dAt: now } }
    );

    // Send reminders to the CA team (web only):
    // 1. Notify assigned employee
    if (assignee) {
      await notifyCa({
        owner: deadline.owner,
        recipient: assignee,
        client: deadline.client?._id || deadline.client,
        engagementId: deadline.engagement,
        type: 'task.due',
        message: `Filing Alert (Due in 10 days): ${deadline.ruleName} for ${clientName} is due on ${dueStr}. Task added to your board.`,
        link: `/dashboard/ca/tasks?client=${deadline.client?._id || deadline.client}`,
        dedupeKey: `filing-10d-task:${deadline._id}:${assignee}`,
      });
      notificationsSent += 1;
    }

    // 2. Also notify the admin/workspace owner if different from assignee
    if (String(deadline.owner) !== String(assignee)) {
      await notifyCa({
        owner: deadline.owner,
        recipient: deadline.owner,
        client: deadline.client?._id || deadline.client,
        engagementId: deadline.engagement,
        type: 'task.due',
        message: `Filing Alert (Due in 10 days): ${deadline.ruleName} for ${clientName} is due on ${dueStr}. Assigned to team.`,
        link: `/dashboard/ca/tasks?client=${deadline.client?._id || deadline.client}`,
        dedupeKey: `filing-10d-task-admin:${deadline._id}:${deadline.owner}`,
      });
      notificationsSent += 1;
    }
  }

  return { dueDeadlines: deadlines.length, tasksCreated, notificationsSent };
};
