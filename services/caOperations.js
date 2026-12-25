// Pure operation rules. Database access and provider calls live in the engine.
// Keeping the contract here makes activation and worker behavior testable without
// allowing a natural-language instruction to become an executable tool call.

export const OPERATION_GOALS = ['document_collection', 'invoice_follow_up'];
export const OPERATION_CHANNELS = ['voice', 'whatsapp', 'email'];
export const OPERATION_STATUSES = ['ready', 'active', 'paused', 'stopped', 'failed'];
export const EXECUTION_STATUSES = ['ready', 'active', 'waiting', 'completed', 'needs_input', 'paused', 'blocked', 'disputed', 'exhausted', 'cancelled', 'failed'];
export const TERMINAL_EXECUTION_STATUSES = ['completed', 'exhausted', 'cancelled', 'failed'];

const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 365 * 24 * 60;
const MAX_DURATION_DAYS = 365;
const MAX_ATTEMPTS = 20;

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const integer = (value, fallback, min, max) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
};

const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

export const normalizeOperationInput = (input = {}, defaults = {}) => {
  const goalInput = input.goal && typeof input.goal === 'object' ? input.goal : {};
  const goalKind = text(goalInput.kind || input.goalKind, 40);
  if (!OPERATION_GOALS.includes(goalKind)) return { ok: false, error: 'Choose a supported operation goal.' };

  const mode = text(goalInput.mode || input.mode, 20) === 'group' ? 'group' : 'single';
  if (mode === 'group' && goalKind === 'invoice_follow_up') return { ok: false, error: 'Invoice follow-ups must target one client.' };

  const clientId = text(goalInput.client || input.clientId, 80);
  const service = text(goalInput.service || input.service, 80);
  const rawClients = Array.isArray(goalInput.clients) ? goalInput.clients : (Array.isArray(input.clientIds) ? input.clientIds : []);
  const clients = [...new Set(rawClients.map((value) => text(value, 80)).filter(Boolean))].slice(0, 200);
  const documentType = text(goalInput.documentType || input.documentType, 80);
  const rawDocuments = Array.isArray(goalInput.documents) ? goalInput.documents : (Array.isArray(input.documents) ? input.documents : []);
  const documents = [...new Set(rawDocuments.map((value) => text(value, 80).toUpperCase()).filter(Boolean))];
  const allPendingDocs = goalInput.allPendingDocs === true || input.allPendingDocs === true;
  const invoiceId = text(goalInput.invoice || input.invoiceId, 80);

  if (mode === 'group') {
    if (!service && !clients.length) return { ok: false, error: 'Choose which clients or service this follow-up is for.' };
    if (!allPendingDocs && !documents.length) return { ok: false, error: 'Choose the documents to collect.' };
  } else {
    if (!clientId) return { ok: false, error: 'Choose one client before activating the operation.' };
    if (goalKind === 'document_collection' && !documentType) return { ok: false, error: 'Choose the document to collect.' };
    if (goalKind === 'invoice_follow_up' && !invoiceId) return { ok: false, error: 'Choose the invoice to follow up.' };
  }

  const completionRule = text(goalInput.completionRule || input.completionRule || (goalKind === 'invoice_follow_up' ? 'paid' : defaults.completionRule || 'received'), 20);
  const validRules = goalKind === 'invoice_follow_up' ? ['paid'] : ['received', 'verified'];
  if (!validRules.includes(completionRule)) return { ok: false, error: 'Choose a valid completion rule for this goal.' };

  const rawChannels = Array.isArray(input.channels) ? input.channels : [];
  if (!rawChannels.length || rawChannels.length > 3) return { ok: false, error: 'Choose one to three approved follow-up channels.' };
  const channels = [];
  for (const raw of rawChannels) {
    const kind = text(raw?.kind || raw?.type, 20);
    if (!OPERATION_CHANNELS.includes(kind)) return { ok: false, error: `Unsupported operation channel: ${kind || 'empty'}.` };
    if (channels.some((channel) => channel.kind === kind)) return { ok: false, error: 'Each follow-up channel can appear only once in the sequence.' };
    channels.push({
      kind,
      voiceAgentId: kind === 'voice' ? text(raw?.voiceAgentId, 80) || null : null,
      templateName: kind === 'whatsapp' ? text(raw?.templateName, 120) : '',
      templateLanguage: kind === 'whatsapp' ? text(raw?.templateLanguage || 'en', 20) || 'en' : 'en',
    });
  }

  const scheduleInput = input.schedule && typeof input.schedule === 'object' ? input.schedule : {};
  const intervalMinutes = integer(scheduleInput.intervalMinutes ?? input.intervalMinutes, integer(defaults.minIntervalMinutes, 3 * 24 * 60, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES), MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
  const timezone = text(scheduleInput.timezone || defaults.timezone || 'Asia/Kolkata', 80);
  const businessStart = text(scheduleInput.businessStart || defaults.businessStart || '10:00', 5);
  const businessEnd = text(scheduleInput.businessEnd || defaults.businessEnd || '19:00', 5);
  if (!timePattern.test(businessStart) || !timePattern.test(businessEnd) || businessStart >= businessEnd) return { ok: false, error: 'Choose a valid local business-hours window.' };

  const attemptDefaults = defaults.maxAttempts || {};
  const capsInput = input.attemptCaps && typeof input.attemptCaps === 'object' ? input.attemptCaps : {};
  const attemptCaps = Object.fromEntries(OPERATION_CHANNELS.map((channel) => [channel, integer(capsInput[channel] ?? attemptDefaults[channel], 3, 1, MAX_ATTEMPTS)]));
  const escalation = input.escalation && typeof input.escalation === 'object' ? input.escalation : {};
  const escalationRecipient = ['owner', 'assignee'].includes(text(escalation.recipient || 'owner', 20)) ? text(escalation.recipient || 'owner', 20) : 'owner';

  return {
    ok: true,
    operation: {
      name: text(input.name || `${goalKind === 'document_collection' ? 'Collect document' : 'Collect invoice payment'} follow-up`, 160),
      instruction: text(input.instruction, 2000),
      schemaVersion: 1,
      goal: {
        kind: goalKind,
        mode,
        client: mode === 'single' ? clientId : null,
        clients: mode === 'group' ? clients : [],
        service: mode === 'group' ? service : '',
        documentType: mode === 'single' ? documentType : '',
        documents: mode === 'group' ? documents : [],
        allPendingDocs: mode === 'group' ? allPendingDocs : false,
        invoice: invoiceId || null,
        completionRule,
      },
      channels,
      schedule: {
        intervalMinutes,
        timezone,
        businessStart,
        businessEnd,
        maxDurationDays: integer(scheduleInput.maxDurationDays ?? input.maxDurationDays, integer(defaults.maxDurationDays, 90, 1, MAX_DURATION_DAYS), 1, MAX_DURATION_DAYS),
        nextRunAt: null,
      },
      attemptCaps,
      escalation: { recipient: escalationRecipient, afterAttempts: integer(escalation.afterAttempts ?? defaults.escalationAfterAttempts, 3, 1, MAX_ATTEMPTS) },
    },
  };
};

export const normalizeOperationUpdate = (input = {}, existing = {}, defaults = {}) => {
  if (['stopped', 'failed'].includes(existing.status)) {
    return { ok: false, error: 'Cannot edit an operation that has been stopped or failed.' };
  }

  const updates = {};

  if (input.name !== undefined) {
    const name = text(input.name, 160);
    if (!name) return { ok: false, error: 'Plan name cannot be empty.' };
    updates.name = name;
  }

  if (input.instruction !== undefined) {
    updates.instruction = text(input.instruction, 2000);
  }

  if (input.channels !== undefined) {
    const rawChannels = Array.isArray(input.channels) ? input.channels : [];
    if (!rawChannels.length || rawChannels.length > 3) {
      return { ok: false, error: 'Choose one to three approved follow-up channels.' };
    }
    const channels = [];
    for (const raw of rawChannels) {
      const kind = text(raw?.kind || raw?.type, 20);
      if (!OPERATION_CHANNELS.includes(kind)) {
        return { ok: false, error: `Unsupported operation channel: ${kind || 'empty'}.` };
      }
      if (channels.some((c) => c.kind === kind)) {
        return { ok: false, error: 'Each follow-up channel can appear only once in the sequence.' };
      }
      channels.push({
        kind,
        voiceAgentId: kind === 'voice' ? text(raw?.voiceAgentId, 80) || null : null,
        templateName: kind === 'whatsapp' ? text(raw?.templateName, 120) : '',
        templateLanguage: kind === 'whatsapp' ? text(raw?.templateLanguage || 'en', 20) || 'en' : 'en',
      });
    }
    updates.channels = channels;
  }

  if (input.schedule && typeof input.schedule === 'object') {
    const s = input.schedule;
    if (s.intervalMinutes !== undefined) {
      const intervalMinutes = integer(s.intervalMinutes, null, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
      if (intervalMinutes === null) return { ok: false, error: 'Invalid interval minutes.' };
      updates['schedule.intervalMinutes'] = intervalMinutes;
    }
    if (s.maxDurationDays !== undefined) {
      const maxDurationDays = integer(s.maxDurationDays, null, 1, MAX_DURATION_DAYS);
      if (maxDurationDays === null) return { ok: false, error: 'Invalid maximum duration days.' };
      updates['schedule.maxDurationDays'] = maxDurationDays;
    }
    if (s.businessStart !== undefined || s.businessEnd !== undefined) {
      const start = text(s.businessStart ?? existing?.schedule?.businessStart ?? defaults.businessStart ?? '10:00', 5);
      const end = text(s.businessEnd ?? existing?.schedule?.businessEnd ?? defaults.businessEnd ?? '19:00', 5);
      if (!timePattern.test(start) || !timePattern.test(end) || start >= end) {
        return { ok: false, error: 'Choose a valid local business-hours window.' };
      }
      updates['schedule.businessStart'] = start;
      updates['schedule.businessEnd'] = end;
    }
    if (s.timezone !== undefined) {
      updates['schedule.timezone'] = text(s.timezone, 80);
    }
  }

  if (input.attemptCaps && typeof input.attemptCaps === 'object') {
    const caps = input.attemptCaps;
    for (const channel of OPERATION_CHANNELS) {
      if (caps[channel] !== undefined) {
        const cap = integer(caps[channel], null, 1, MAX_ATTEMPTS);
        if (cap === null) return { ok: false, error: `Attempt cap for ${channel} must be between 1 and ${MAX_ATTEMPTS}.` };
        updates[`attemptCaps.${channel}`] = cap;
      }
    }
  }

  if (input.goal && typeof input.goal === 'object') {
    const goalKind = existing?.goal?.kind;
    const g = input.goal;
    if (g.completionRule !== undefined) {
      const rule = text(g.completionRule, 20);
      const validRules = goalKind === 'invoice_follow_up' ? ['paid'] : ['received', 'verified'];
      if (!validRules.includes(rule)) {
        return { ok: false, error: 'Choose a valid completion rule for this goal.' };
      }
      updates['goal.completionRule'] = rule;
    }
    if (goalKind === 'document_collection') {
      if (existing?.goal?.mode === 'group') {
        if (g.allPendingDocs !== undefined) {
          updates['goal.allPendingDocs'] = Boolean(g.allPendingDocs);
        }
        if (Array.isArray(g.documents)) {
          const documents = [...new Set(g.documents.map((d) => text(d, 80).toUpperCase()).filter(Boolean))];
          if (!documents.length && !(updates['goal.allPendingDocs'] ?? existing?.goal?.allPendingDocs)) {
            return { ok: false, error: 'Choose the documents to collect.' };
          }
          updates['goal.documents'] = documents;
        }
      } else {
        if (g.documentType !== undefined) {
          const dt = text(g.documentType, 80).toUpperCase();
          if (!dt) return { ok: false, error: 'Choose the document to collect.' };
          updates['goal.documentType'] = dt;
        }
      }
    }
  }

  return { ok: true, updates };
};

export const isExecutionTerminal = (status) => TERMINAL_EXECUTION_STATUSES.includes(status);

// Documents a single execution is chasing. Group operations snapshot the
// client's pending documents onto the execution at activation, so a single
// client is never asked for the same document twice and completion is local to
// that client. Single-client operations fall back to the operation goal.
export const operationDocuments = (operation, execution = null) => {
  const target = Array.isArray(execution?.documents) && execution.documents.length
    ? execution.documents
    : (Array.isArray(operation?.goal?.documents) && operation.goal.documents.length
      ? operation.goal.documents
      : [operation?.goal?.documentType].filter(Boolean));
  return [...new Set(target.map((doc) => String(doc || '').toUpperCase()).filter(Boolean))];
};

export const goalSatisfied = ({ operation, client, invoice, execution = null }) => {
  const goal = operation?.goal || {};
  if (goal.kind === 'document_collection') {
    const documents = operationDocuments(operation, execution);
    if (!documents.length) return false;
    return documents.every((documentType) => (client?.receivedDocs || []).some((doc) => String(doc?.docType || '').toUpperCase() === documentType && (goal.completionRule === 'verified' ? doc.status === 'verified' : ['received', 'verified'].includes(doc.status))));
  }
  if (goal.kind === 'invoice_follow_up') return invoice && (invoice.status === 'paid' || invoice.status === 'cancelled' || Number(invoice.paidPaise || 0) >= Number(invoice.totalPaise || 0));
  return false;
};

export const nextChannel = (operation, execution) => operation?.channels?.[Number(execution?.nextActionIndex || 0)] || null;

export const nextExecutionAfterRound = ({ operation, execution, now = new Date(), sent = true }) => {
  if (!sent) return { cycle: Number(execution?.cycle || 0), nextActionIndex: 0, status: 'blocked', nextEligibleAt: null };
  return {
    cycle: Number(execution?.cycle || 0) + 1,
    nextActionIndex: 0,
    status: 'waiting',
    nextEligibleAt: new Date(new Date(now).getTime() + Number(operation?.schedule?.intervalMinutes || 15) * 60_000),
  };
};

export const nextExecutionAfterAction = ({ operation, execution, now = new Date(), sent = true }) => {
  const index = Number(execution?.nextActionIndex || 0);
  const last = index >= (operation?.channels?.length || 1) - 1;
  if (!sent) return { nextActionIndex: index, cycle: Number(execution?.cycle || 0), status: 'blocked', nextEligibleAt: null };
  return {
    nextActionIndex: last ? 0 : index + 1,
    cycle: last ? Number(execution?.cycle || 0) + 1 : Number(execution?.cycle || 0),
    status: 'waiting',
    nextEligibleAt: new Date(new Date(now).getTime() + Number(operation?.schedule?.intervalMinutes || 15) * 60_000),
  };
};

// Follow-ups repeat on a fixed interval. The client's slot offset keeps the
// audience spread within the same cycle, and the activation anchor keeps cycles
// aligned so a late worker jumps to the next cycle instead of drifting.
export const nextCycleEligibleAt = ({ now = new Date(), intervalMinutes = 60, slotOffsetMs = 0, anchor = null } = {}) => {
  const interval = Math.max(15, Number(intervalMinutes || 60)) * 60_000;
  const offset = Math.max(0, Number(slotOffsetMs || 0));
  const nowMs = new Date(now).getTime();
  const base = anchor ? new Date(anchor).getTime() : nowMs;
  const cycles = Math.floor(Math.max(0, nowMs - base) / interval) + 1;
  return new Date(base + cycles * interval + offset);
};

// Attempt caps are a consecutive-failure limit, not a lifetime total. The
// operation keeps cycling until the goal is met or its duration expires.
export const channelAttemptState = ({ failures = 0, cap = 3 } = {}) => {
  const limit = Math.max(1, Number(cap || 3));
  const count = Math.max(0, Number(failures || 0));
  return { failures: count, cap: limit, exhausted: count >= limit, remaining: Math.max(0, limit - count) };
};

export const computeStaggerMs = ({ intervalMinutes = 60, count = 1 } = {}) => {
  if (Number(count) <= 1) return 0;
  const intervalMs = Math.max(15, Number(intervalMinutes || 60)) * 60_000;
  const windowMs = Math.min(60_000, intervalMs / 4);
  return Math.min(20_000, Math.max(250, Math.floor(windowMs / (Number(count) - 1))));
};

export const eventCompletion = ({ operation, eventType, payload = {}, execution = null, now = new Date() }) => {
  if (eventType === 'client.opted_out' || eventType === 'client.archived') return { status: 'cancelled', reason: eventType.replace('.', ' ') };
  if (eventType === 'invoice.disputed' || payload.intent === 'dispute') return { status: 'disputed', reason: 'Client or staff marked the invoice as disputed.' };
  if (eventType === 'client.message_received' && ['stop', 'opt_out'].includes(payload.intent)) return { status: 'cancelled', reason: 'Client asked the firm to stop follow-ups.' };
  if (eventType === 'document.rejected' && payload.docType) {
    const documents = operationDocuments(operation, execution);
    if (documents.includes(String(payload.docType).toUpperCase())) {
      return {
        status: 'waiting',
        reason: 'Document rejected; awaiting resubmission',
        nextEligibleAt: now,
        nextActionIndex: 0,
        rejectionReason: text(String(payload.reason || ''), 300),
      };
    }
  }
  if (eventType.startsWith('document.') && payload.docType) {
    const documents = operationDocuments(operation, execution);
    const matches = documents.includes(String(payload.docType).toUpperCase());
    if (matches) {
      // The caller re-checks the client's remaining pending documents before
      // completing, so receiving one of several documents does not close a
      // group follow-up early.
      if (operation.goal.completionRule === 'verified' && eventType === 'document.verified') return { status: 'completed', reason: 'Document verified', needsSatisfiedCheck: true };
      if (operation.goal.completionRule === 'received' && ['document.received', 'document.verified'].includes(eventType)) return { status: 'completed', reason: 'Document received', needsSatisfiedCheck: true };
    }
  }
  if (eventType === 'client.message_received' && payload.intent === 'payment_claim') return { status: 'disputed', reason: 'Client claims payment; staff review is required.' };
  if (eventType === 'invoice.payment_recorded' && String(payload.invoiceId || '') === String(operation?.goal?.invoice || '') && (payload.invoiceStatus === 'paid' || payload.invoiceStatus === 'cancelled')) return { status: 'completed', reason: `Invoice ${payload.invoiceStatus}` };
  return null;
};
