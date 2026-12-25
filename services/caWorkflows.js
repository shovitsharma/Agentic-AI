// Pure helpers for the CA workflow engine. Nothing here touches the database so
// the rules can be unit tested without Mongo.

export const WORKFLOW_TRIGGERS = [
  'client.created',
  'document.missing',
  'document.uploaded',
  'task.due',
  'invoice.due',
  'deadline.approaching',
];

export const WORKFLOW_TRIGGER_LABELS = {
  'client.created': 'A client is created',
  'document.missing': 'Documents are missing',
  'document.uploaded': 'A document is uploaded',
  'task.due': 'A task is due soon',
  'invoice.due': 'An invoice is due',
  'deadline.approaching': 'A compliance deadline is near',
};

// Invoices and compliance deadlines arrive in later phases. The catalog keeps
// their names so rules can be written now, but the engine reports that the
// source is not available instead of pretending a run happened.
export const WORKFLOW_TRIGGER_SOURCES = {
  'client.created': 'ready',
  'document.missing': 'ready',
  'document.uploaded': 'ready',
  'task.due': 'ready',
  'invoice.due': 'pending-invoices',
  'deadline.approaching': 'pending-deadlines',
};

export const WORKFLOW_ACTIONS = [
  'notify_staff',
  'create_task',
  'escalate',
  'stop_workflow',
  'send_email',
  'send_whatsapp',
];

export const WORKFLOW_ACTION_LABELS = {
  notify_staff: 'Notify staff in the app',
  create_task: 'Create a task',
  escalate: 'Escalate to managers',
  stop_workflow: 'Stop this workflow for the client',
  send_email: 'Send an email',
  send_whatsapp: 'Send a WhatsApp template',
};

export const WORKFLOW_RECIPIENTS = ['owner', 'assignee', 'client'];

// Older saved rules used "notify"; keep them working.
export const WORKFLOW_ACTION_ALIASES = { notify: 'notify_staff' };

export const MIN_EVERY_MINUTES = 15;
export const MAX_EVERY_MINUTES = 365 * 24 * 60;
export const DEFAULT_EVERY_MINUTES = 24 * 60;

const cleanList = (input, max = 20, maxLength = 80) => {
  if (!Array.isArray(input)) return [];
  return [...new Set(input
    .map((value) => String(value || '').trim().slice(0, maxLength))
    .filter(Boolean))]
    .slice(0, max);
};

const clampMinutes = (value, fallback) => {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return fallback;
  return Math.min(MAX_EVERY_MINUTES, Math.max(MIN_EVERY_MINUTES, Math.round(minutes)));
};

const normalizeAction = (raw) => {
  const requestedType = String(raw?.type || 'notify_staff').trim();
  const type = WORKFLOW_ACTION_ALIASES[requestedType] || requestedType;
  if (!WORKFLOW_ACTIONS.includes(type)) return { ok: false, error: `Unknown workflow action: ${requestedType}` };

  const defaultRecipient = type === 'send_email' || type === 'send_whatsapp' ? 'client' : 'owner';
  const requestedRecipient = String(raw?.recipient || defaultRecipient).trim();
  if (!WORKFLOW_RECIPIENTS.includes(requestedRecipient)) {
    return { ok: false, error: `Unknown workflow recipient: ${requestedRecipient}` };
  }

  const dueInHours = Number(raw?.dueInHours ?? 24);
  return {
    ok: true,
    action: {
      type,
      recipient: requestedRecipient,
      message: String(raw?.message || '').trim().slice(0, 200),
      title: String(raw?.title || '').trim().slice(0, 160),
      dueInHours: Number.isFinite(dueInHours) ? Math.min(720, Math.max(1, Math.round(dueInHours))) : 24,
    },
  };
};

export const normalizeWorkflowInput = (input = {}, existing = {}) => {
  const name = String(input.name ?? existing.name ?? '').trim().slice(0, 120);
  if (!name) return { ok: false, error: 'Give the workflow a name.' };

  const trigger = String(input.trigger ?? existing.trigger ?? 'document.missing').trim();
  if (!WORKFLOW_TRIGGERS.includes(trigger)) return { ok: false, error: `Unknown workflow trigger: ${trigger}` };

  const conditionsInput = input.conditions && typeof input.conditions === 'object' ? input.conditions : {};
  const existingConditions = existing.conditions || {};
  const fallbackMinPending = trigger === 'document.missing' ? 1 : 0;
  const minPendingDocs = Number(conditionsInput.minPendingDocs ?? existingConditions.minPendingDocs ?? fallbackMinPending);
  const conditions = {
    stages: conditionsInput.stages !== undefined ? cleanList(conditionsInput.stages, 20, 40) : cleanList(existingConditions.stages, 20, 40),
    services: conditionsInput.services !== undefined ? cleanList(conditionsInput.services, 20, 80) : cleanList(existingConditions.services, 20, 80),
    minPendingDocs: Number.isFinite(minPendingDocs) ? Math.min(100, Math.max(0, Math.trunc(minPendingDocs))) : fallbackMinPending,
  };

  const source = Array.isArray(input.actions)
    ? input.actions
    : (Array.isArray(existing.actions) && existing.actions.length
      ? existing.actions
      : [{ type: 'notify_staff', recipient: 'owner', message: '' }]);
  if (!source.length) return { ok: false, error: 'Add at least one action.' };
  if (source.length > 5) return { ok: false, error: 'A workflow can have at most five actions.' };

  const actions = [];
  for (const raw of source) {
    const parsed = normalizeAction(raw);
    if (!parsed.ok) return parsed;
    actions.push(parsed.action);
  }

  const scheduleInput = input.schedule && typeof input.schedule === 'object' ? input.schedule : {};
  const existingSchedule = existing.schedule || {};
  const schedule = {
    everyMinutes: clampMinutes(scheduleInput.everyMinutes, clampMinutes(existingSchedule.everyMinutes, DEFAULT_EVERY_MINUTES)),
    nextRunAt: existingSchedule.nextRunAt || null,
  };

  const enabled = typeof input.enabled === 'boolean' ? input.enabled : (existing.enabled ?? true);

  return {
    ok: true,
    workflow: { name, trigger, conditions, actions, schedule, enabled },
  };
};

export const matchesWorkflowConditions = (workflow, client, pendingDocs) => {
  const conditions = workflow?.conditions || {};
  const pending = Array.isArray(pendingDocs) ? pendingDocs.length : Math.max(0, Number(pendingDocs) || 0);

  const stages = conditions.stages || [];
  if (stages.length && !stages.includes(client?.stage)) return false;

  const services = conditions.services || [];
  if (services.length) {
    const clientServices = new Set([client?.serviceType, ...(client?.services || [])].filter(Boolean));
    if (!services.some((service) => clientServices.has(service))) return false;
  }

  return pending >= (conditions.minPendingDocs ?? 0);
};

export const workflowSlot = (now = Date.now(), everyMinutes = DEFAULT_EVERY_MINUTES) =>
  Math.floor(new Date(now).getTime() / (everyMinutes * 60_000));

export const workflowJobId = (workflowId, now = Date.now(), everyMinutes = DEFAULT_EVERY_MINUTES) =>
  `ca-workflow:${workflowId}:${workflowSlot(now, everyMinutes)}`;

export const workflowNextRunAt = (now = new Date(), everyMinutes = DEFAULT_EVERY_MINUTES) =>
  new Date(new Date(now).getTime() + everyMinutes * 60_000);

export const workflowMessage = (action, client) => {
  const template = String(action?.message || '').trim() || '{client} still has documents pending.';
  return template.replaceAll('{client}', String(client?.name || 'This client')).slice(0, 200);
};

export const workflowTaskTitle = (action, client) => {
  const template = String(action?.title || '').trim() || 'Follow up with {client}';
  return template.replaceAll('{client}', String(client?.name || 'this client')).slice(0, 160);
};
