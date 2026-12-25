// caOperationAgent.js
// Core multi-turn AI agent for the Operations Assistant chatbot.
// Handles tool calling, context assembly, and response formatting.

import { geminiGenerateText, getGoogleApiKey } from './googleAi.js';
import { planCaOperation, loadPlannerContext, buildPlannerPrompt } from './caOperationPlanner.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';
import CaOperationEvent from '../models/CaOperationEvent.js';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { pauseOperationRow, resumeOperationRow, stopOperationRow } from './caOperationControl.js';
import axios from 'axios';
import mongoose from 'mongoose';

const AGENT_MODEL = process.env.CA_AGENT_MODEL || 'gemini-3.5-flash';

// ---------------------------------------------------------------------------
// Internal tool functions
// ---------------------------------------------------------------------------

/**
 * Returns live status summary of operations (ready, active, paused, stopped, completed).
 */
const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Words that appear in many company names and say nothing about WHICH client is meant.
const GENERIC_NAME_WORDS = new Set(['llc', 'ltd', 'limited', 'pvt', 'private', 'inc', 'llp', 'co', 'corp', 'company', 'and', 'the', 'of', 'sons', 'traders', 'enterprises']);

/**
 * Finds clients from whatever the user typed, tolerating spacing, punctuation, case, partial names
 * and phone numbers. "Kiran LLC" finds "KiranLLC", "kiran" finds "Kiran LLC", "9000115501" finds the
 * client with phone +919000115501. Tries the most precise match first and only loosens if nothing matches.
 * Returns { matches, suggestions }: suggestions are close names to offer when nothing matched.
 */
export const findClients = async ({ owner, text, limit = 5, extraFilter = {} }) => {
  const raw = String(text || '').trim();
  if (!raw) return { matches: [], suggestions: [] };
  const base = { owner, archivedAt: null, ...extraFilter }; // extraFilter = the staff member's client scope
  const pick = (filter) => CaClient.find({ ...base, ...filter }).select('_id name phone').limit(limit).lean();

  // 1. Same letters/digits in the same order, ignoring any spaces or punctuation between them.
  const squashed = raw.replace(/[^\p{L}\p{N}]/gu, '');
  if (squashed) {
    const gapped = [...squashed].map((ch) => escapeRegex(ch)).join('[^\\p{L}\\p{N}]*');
    const found = await pick({ name: new RegExp(gapped, 'iu') });
    if (found.length) return { matches: found, suggestions: [] };
  }

  // 2. A phone number (7+ digits): compare the last 10 digits.
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 7) {
    const found = await pick({ phone: new RegExp(`${digits.slice(-10)}$`) });
    if (found.length) return { matches: found, suggestions: [] };
  }

  // 3. Every word appears somewhere in the name, then only the distinctive words.
  const words = raw.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2);
  const distinctive = words.filter((w) => !GENERIC_NAME_WORDS.has(w));
  for (const group of [words, distinctive]) {
    if (!group.length) continue;
    const found = await pick({ $and: group.map((w) => ({ name: new RegExp(escapeRegex(w), 'i') })) });
    if (found.length) return { matches: found, suggestions: [] };
  }

  // 4. Nothing matched: offer the closest names so the user can just pick one.
  const lead = (distinctive[0] || words[0] || squashed).slice(0, 3);
  const suggestions = lead.length >= 2
    ? (await pick({ name: new RegExp(escapeRegex(lead), 'i') })).map((c) => c.name)
    : [];
  return { matches: [], suggestions };
};

export const toolGetOperationsStatus = async ({ owner, clientId, clientName, status, operationId }) => {
  try {
    let resolvedClientId = clientId;
    if (!resolvedClientId && clientName) {
      const { matches } = await findClients({ owner, text: clientName });
      if (!matches.length) return []; // asked about a client that doesn't exist: show nothing, not everything
      resolvedClientId = matches.length === 1 ? matches[0]._id : { $in: matches.map((c) => c._id) };
    }

    const filter = { owner };
    if (status) {
      filter.status = status;
    } else {
      filter.status = { $in: ['ready', 'active', 'paused', 'stopped', 'completed', 'failed'] };
    }
    if (resolvedClientId) {
      filter['goal.client'] = resolvedClientId;
    }
    if (operationId && mongoose.isValidObjectId(operationId)) {
      filter._id = operationId; // asked about one specific operation: return only that one
    }

    const operations = await CaOperation.find(filter)
      .populate('goal.client', 'name')
      .sort({ updatedAt: -1 })
      .limit(10)
      .lean();

    if (!operations.length) return [];

    const operationIds = operations.map((op) => op._id);
    const executions = await CaOperationExecution.find({ operation: { $in: operationIds } })
      .select('operation status counters lastEvent lastEventAt nextEligibleAt')
      .lean();

    const execByOp = {};
    for (const exec of executions) {
      const key = String(exec.operation);
      if (!execByOp[key]) execByOp[key] = [];
      execByOp[key].push(exec);
    }

    return operations.map((op) => {
      const execs = execByOp[String(op._id)] || [];
      const total = execs.length;
      const completed = execs.filter((e) => e.status === 'completed').length;
      const active = execs.filter((e) => ['active', 'waiting', 'ready'].includes(e.status)).length;
      const failed = execs.filter((e) => ['failed', 'exhausted', 'blocked'].includes(e.status)).length;

      return {
        operationId: String(op._id),
        name: op.name,
        status: op.status,
        clientName: op.goal?.client?.name || op.goal?.service || null,
        documentType: op.goal?.documentType || (op.goal?.documents || []).join(', ') || null,
        // Only operations that can still run have a next attempt; stopped/finished ones do not.
        nextRunAt: ['active', 'ready'].includes(op.status) ? op.schedule?.nextRunAt || null : null,
        executionSummary: { total, completed, active, failed },
      };
    });
  } catch (err) {
    console.warn('[caOperationAgent] toolGetOperationsStatus error:', err.message);
    return [];
  }
};

/**
 * Returns call/event history for an operation, resolvable by ID, clientName, query, or latest.
 */
export const toolGetOperationHistory = async ({ owner, operationId, clientName, clientId, query }) => {
  try {
    let targetOp = null;
    if (operationId && mongoose.isValidObjectId(operationId)) {
      targetOp = await CaOperation.findOne({ _id: operationId, owner })
        .populate('goal.client', 'name')
        .lean();
    }

    // An explicit ID that matched nothing must NOT fall through to a search (an empty search returns the latest operation).
    if (!targetOp && !operationId) {
      const filter = { owner };
      if (clientId) {
        filter['goal.client'] = clientId;
      } else if (clientName) {
        const { matches } = await findClients({ owner, text: clientName });
        if (matches.length) {
          filter['goal.client'] = { $in: matches.map((c) => c._id) };
        } else {
          filter.name = new RegExp(escapeRegex(clientName.trim()), 'i');
        }
      }
      if (query) {
        const cleanQuery = escapeRegex(query.trim());
        filter.$or = [
          { name: new RegExp(cleanQuery, 'i') },
          { 'goal.documentType': new RegExp(cleanQuery, 'i') },
          { 'goal.documents': new RegExp(cleanQuery, 'i') },
        ];
      }
      targetOp = await CaOperation.findOne(filter)
        .populate('goal.client', 'name')
        .sort({ updatedAt: -1 })
        .lean();
    }

    // The user pointed at something specific (an ID, a client, or a search term) but nothing matched:
    // say so instead of silently showing a different operation.
    const askedForSomethingSpecific = Boolean(operationId || clientName || (query && query.trim()));
    if (!targetOp && askedForSomethingSpecific) {
      return {
        attempts: [],
        events: [],
        operation: null,
        message: 'No matching operation was found in your workspace. Do not show or guess a different operation.',
      };
    }

    if (!targetOp) {
      // Nothing specific requested (e.g. "show the latest"): use the most recent operation
      targetOp = await CaOperation.findOne({ owner })
        .populate('goal.client', 'name')
        .sort({ updatedAt: -1 })
        .lean();
    }

    if (!targetOp) {
      return { attempts: [], events: [], operation: null, message: 'No operations found in your workspace.' };
    }

    const targetOpId = targetOp._id;
    const [attempts, events] = await Promise.all([
      CaOperationAttempt.find({ owner, operation: targetOpId })
        .populate('client', 'name')
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
      CaOperationEvent.find({ owner, operation: targetOpId })
        .sort({ occurredAt: -1 })
        .limit(30)
        .lean(),
    ]);

    return {
      operation: {
        operationId: String(targetOp._id),
        name: targetOp.name,
        status: targetOp.status,
        clientName: targetOp.goal?.client?.name || targetOp.goal?.service || null,
        documentType: targetOp.goal?.documentType || (targetOp.goal?.documents || []).join(', ') || null,
        channels: (targetOp.channels || []).map((c) => c.kind),
        stoppedAt: targetOp.stoppedAt || null,
        stopReason: targetOp.stopReason || null,
        pausedAt: targetOp.pausedAt || null,
        createdAt: targetOp.createdAt,
      },
      attempts: attempts.map((a) => ({
        channel: a.channel,
        status: a.status,
        recipient: a.recipient,
        clientName: a.client?.name || a.clientName || null,
        createdAt: a.createdAt,
        error: a.error || null,
      })),
      events: events.map((e) => ({
        kind: e.type || e.kind || 'activity', // the event's name is stored as `type`
        channel: e.channel,
        occurredAt: e.occurredAt,
        summary: e.summary || e.payload?.status || null,
        details: e.payload?.holderName ? `Holder: ${e.payload.holderName}, Doc#: ${e.payload.docNumber || ''}` : null,
      })),
    };
  } catch (err) {
    console.warn('[caOperationAgent] toolGetOperationHistory error:', err.message);
    return { attempts: [], events: [], operation: null, error: err.message };
  }
};

/**
 * Returns client profile + pending invoices + pending docs.
 */
export const toolGetClientContext = async ({ owner, clientId, clientName }) => {
  try {
    let resolvedId = clientId;
    if (!resolvedId && clientName) {
      const { matches, suggestions } = await findClients({ owner, text: clientName });
      if (matches.length > 1) {
        return { client: null, invoices: [], pendingDocs: [], ambiguous: matches.map((m) => m.name), message: 'More than one client matches that name. Ask which one.' };
      }
      if (!matches.length) {
        return { client: null, invoices: [], pendingDocs: [], suggestions, message: 'No matching client was found.' };
      }
      resolvedId = matches[0]._id;
    }
    if (!resolvedId) return { client: null, invoices: [], pendingDocs: [], message: 'No matching client was found.' };

    const [client, invoices] = await Promise.all([
      CaClient.findOne({ _id: resolvedId, owner })
        .select('name phone requiredDocs receivedDocs services serviceType')
        .lean(),
      CaInvoice.find({
        owner,
        client: resolvedId,
        status: { $in: ['sent', 'partially_paid', 'overdue'] },
      })
        .select('invoiceNumber status dueAt totalPaise paidPaise')
        .limit(10)
        .lean(),
    ]);

    if (!client) return { client: null, invoices: [], pendingDocs: [], message: 'No matching client was found.' };

    const receivedDocTypes = new Set((client.receivedDocs || []).map((d) => d.docType));
    const pendingDocs = (client.requiredDocs || []).filter((doc) => !receivedDocTypes.has(doc));

    return { client, invoices, pendingDocs };
  } catch (err) {
    console.warn('[caOperationAgent] toolGetClientContext error:', err.message);
    return { client: null, invoices: [], pendingDocs: [], error: err.message };
  }
};

/**
 * Follow-up activity (calls, WhatsApp, emails) over the last N hours, firm-wide or for one client.
 */
export const toolGetActivitySummary = async ({ owner, clientId, hours }) => {
  try {
    const windowHours = Math.min(Math.max(Number(hours) || 24, 1), 24 * 30);
    const since = new Date(Date.now() - windowHours * 3600 * 1000);
    const filter = { owner, createdAt: { $gte: since } };
    if (clientId) filter.client = clientId;

    const attempts = await CaOperationAttempt.find(filter)
      .populate('client', 'name')
      .populate('operation', 'name')
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();

    const byChannel = {};
    const byStatus = {};
    for (const a of attempts) {
      byChannel[a.channel] = (byChannel[a.channel] || 0) + 1;
      byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    }
    return {
      periodHours: windowHours,
      totalAttempts: attempts.length,
      byChannel,
      byStatus,
      recent: attempts.slice(0, 15).map((a) => ({
        channel: a.channel,
        status: a.status,
        clientName: a.client?.name || null,
        operationName: a.operation?.name || null,
        error: a.error || null,
        createdAt: a.createdAt,
      })),
    };
  } catch (err) {
    console.warn('[caOperationAgent] toolGetActivitySummary error:', err.message);
    return { periodHours: hours || 24, totalAttempts: 0, byChannel: {}, byStatus: {}, recent: [], error: err.message };
  }
};

/**
 * Clients whose follow-up is stuck: blocked, disputed, failed, exhausted, or waiting on staff input,
 * inside operations that are still live (active or paused).
 */
export const toolGetProblemClients = async ({ owner, clientId }) => {
  try {
    const liveOps = await CaOperation.find({ owner, status: { $in: ['active', 'paused'] } }).select('_id name').lean();
    if (!liveOps.length) return { problems: [], message: 'There are no active or paused operations.' };
    const opById = new Map(liveOps.map((op) => [String(op._id), op]));
    const filter = {
      owner,
      operation: { $in: liveOps.map((op) => op._id) },
      status: { $in: ['blocked', 'disputed', 'failed', 'exhausted', 'needs_input'] },
    };
    if (clientId) filter.client = clientId;
    const rows = await CaOperationExecution.find(filter)
      .populate('client', 'name')
      .sort({ updatedAt: -1 })
      .limit(25)
      .lean();
    return {
      problems: rows.map((r) => ({
        clientName: r.client?.name || null,
        operationId: String(r.operation),
        operationName: opById.get(String(r.operation))?.name || null,
        status: r.status,
        reason: r.lastError || r.stopReason || r.lastEvent || null,
      })),
    };
  } catch (err) {
    console.warn('[caOperationAgent] toolGetProblemClients error:', err.message);
    return { problems: [], error: err.message };
  }
};

/**
 * Uses the planner to propose a new operation.
 */
const toolPlanOperation = async ({ owner, instruction, clientId, context }) => {
  try {
    const result = await planCaOperation({
      instruction,
      context,
      targetClientId: clientId || null,
    });
    return result; // { ok, proposal, unresolved, explanation }
  } catch (err) {
    console.warn('[caOperationAgent] toolPlanOperation error:', err.message);
    return {
      ok: false,
      unavailable: true,
      unresolved: ['Planning assistant encountered an error. Please try again or use the manual form.'],
      explanation: '',
      proposal: null,
    };
  }
};

// Which operation statuses each action can be applied to.
const CONTROLLABLE_STATUSES = {
  pause: ['active'],
  resume: ['paused'],
  stop: ['active', 'paused', 'ready'],
};

/**
 * Pauses, resumes, or stops an operation using the SAME logic as the Operations page buttons.
 * Only acts when exactly one operation matches. If several match, it asks instead of guessing.
 */
export const toolControlOperation = async ({ owner, ctx, operationId, clientName, query, action, reason }) => {
  try {
    const allowed = CONTROLLABLE_STATUSES[action];
    if (!allowed) return { success: false, error: `Unknown action: ${action}` };

    let target = null;
    if (operationId && mongoose.isValidObjectId(operationId)) {
      target = await CaOperation.findOne({ _id: operationId, owner });
      if (!target) return { success: false, error: 'No operation with that ID exists in this workspace.' };
    } else {
      const filter = { owner, status: { $in: allowed } };
      if (clientName) {
        const { matches: clients, suggestions } = await findClients({ owner, text: clientName });
        if (!clients.length) {
          return { success: false, error: `No client matching "${clientName}" was found.`, suggestions };
        }
        filter['goal.client'] = { $in: clients.map((c) => c._id) };
      }
      if (query && query.trim()) {
        const q = new RegExp(escapeRegex(query.trim()), 'i');
        filter.$or = [{ name: q }, { 'goal.documentType': q }, { 'goal.documents': q }];
      }
      if (!clientName && !(query && query.trim())) {
        return { success: false, error: 'Tell me which operation (its client and document, or its ID).' };
      }
      const candidates = await CaOperation.find(filter).populate('goal.client', 'name').sort({ updatedAt: -1 }).limit(8);
      if (!candidates.length) {
        return { success: false, error: `There is no operation that can be ${action === 'stop' ? 'stopped' : `${action}d`} matching that description.` };
      }
      if (candidates.length > 1) {
        return {
          success: false,
          ambiguous: true,
          error: 'More than one operation matches. Nothing was changed. Ask the user which one.',
          candidates: candidates.map((op) => ({
            operationId: String(op._id),
            name: op.name,
            status: op.status,
            clientName: op.goal?.client?.name || null,
          })),
        };
      }
      target = candidates[0];
    }

    if (action === 'pause') await pauseOperationRow(ctx, target);
    else if (action === 'resume') await resumeOperationRow(ctx, target);
    else await stopOperationRow(ctx, target, reason || 'Stopped via assistant');

    const fresh = await CaOperation.findById(target._id).populate('goal.client', 'name').lean();
    return {
      success: true,
      action,
      operation: {
        operationId: String(fresh._id),
        name: fresh.name,
        status: fresh.status,
        clientName: fresh.goal?.client?.name || null,
      },
    };
  } catch (err) {
    if (err instanceof ErrorHandler) return { success: false, error: err.message };
    console.warn('[caOperationAgent] toolControlOperation error:', err.message);
    return { success: false, error: 'Something went wrong while changing the operation. Nothing was confirmed.' };
  }
};

// ---------------------------------------------------------------------------
// LLM helpers
// ---------------------------------------------------------------------------

const parseJsonSafe = (raw) => {
  if (!raw) return null;
  const text = String(raw).replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
};

const groqChat = async (messages, { temperature = 0.3, maxTokens = 1500 } = {}) => {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  try {
    const response = await axios.post(
      `${process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1'}/chat/completions`,
      {
        model: process.env.GROQ_PLANNER_MODEL || process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
        messages,
        temperature,
        max_tokens: maxTokens,
      },
      { timeout: 25000, headers: { Authorization: `Bearer ${apiKey}` } },
    );
    console.info('[caOperationAgent] answered by Groq model', response.data?.model || 'unknown');
    return response.data?.choices?.[0]?.message?.content || null;
  } catch (err) {
    console.warn('[caOperationAgent] Groq chat failed:', err.message);
    return null;
  }
};

/**
 * Calls Gemini with a prompt, falls back to Groq on failure/no key.
 */
const llmCall = async (systemPrompt, userPrompt, { temperature = 0.3, maxTokens = 1500, json = false } = {}) => {
  // Try Gemini first
  try {
    const key = await getGoogleApiKey();
    if (key) {
      const text = await geminiGenerateText({
        model: AGENT_MODEL,
        systemInstruction: systemPrompt,
        parts: [{ text: userPrompt }],
        temperature,
        maxOutputTokens: maxTokens,
        // The routing step needs JSON; the written summary must be plain markdown text.
        responseMimeType: json ? 'application/json' : 'text/plain',
      });
      if (text) return text;
    } else {
      console.warn('[caOperationAgent] no Gemini API key is configured; falling back to Groq');
    }
  } catch (err) {
    console.warn('[caOperationAgent] Gemini call failed:', err.message);
  }
  // Groq fallback
  return groqChat([
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ], { temperature, maxTokens });
};

// ---------------------------------------------------------------------------
// Context summary builder
// ---------------------------------------------------------------------------

const buildContextSummary = (plannerContext) => {
  if (!plannerContext) return 'No workspace context loaded.';
  const { clients = [], invoices = [], agents = [], settings = {} } = plannerContext;
  const lines = [
    `Clients: ${clients.length} total`,
    `Open invoices: ${invoices.length}`,
    `Voice agents configured: ${agents.length}`,
    settings.timezone ? `Timezone: ${settings.timezone}` : '',
    settings.businessStart ? `Business hours: ${settings.businessStart} – ${settings.businessEnd || '19:00'}` : '',
  ].filter(Boolean);
  return lines.join(' | ');
};

// ---------------------------------------------------------------------------
// Main exported function
// ---------------------------------------------------------------------------

/**
 * Runs one turn of the Operations Assistant agent.
 *
 * @param {Object} params
 * @param {*}       params.owner           - Workspace owner ObjectId
 * @param {*}       params.branchId        - Branch ObjectId or null
 * @param {*}       params.clientId        - Optional: scope all tools to this client
 * @param {Array}   params.messages        - Chat history [{role, content, type, metadata}]
 * @param {string}  params.instruction     - New user message
 * @param {Object}  params.plannerContext  - Pre-loaded planner context
 *
 * @returns {Promise<{role, content, type, metadata}>}
 */
/**
 * If the user is asking about ONE specific operation (their message contains its ID, or the model matched a
 * single operation for a status question), always answer about exactly that operation.
 * The model sometimes picks the "all operations" tool, which ignores the ID and dumps every operation.
 */
export const routeSingleOperationQuestion = ({ instruction, tool, toolArgs = {} }) => {
  const mentionedId = String(instruction || '').match(/\b[a-f0-9]{24}\b/i)?.[0];
  const singleId = mentionedId || (tool === 'get_operations_status' ? toolArgs.operationId : null);
  if (singleId && !['control_operation', 'plan_operation'].includes(tool)) {
    return { tool: 'get_operation_history', toolArgs: { ...toolArgs, operationId: singleId } };
  }
  return { tool, toolArgs };
};

export const runAgentTurn = async ({ owner, branchId, clientId, messages = [], instruction, plannerContext, ctx = null, llm = llmCall }) => {
  const contextSummary = buildContextSummary(plannerContext);

  // Pre-load recent operations in workspace/client so the agent knows their names, clients, statuses, and IDs!
  let recentOperationsList = [];
  if (mongoose.connection.readyState === 1) {
    try {
      const ops = await CaOperation.find({
        owner,
        ...(clientId ? { 'goal.client': clientId } : {}),
      })
        .populate('goal.client', 'name')
        .sort({ updatedAt: -1 })
        .limit(15)
        .lean();

      recentOperationsList = ops.map((op) => ({
        operationId: String(op._id),
        name: op.name,
        status: op.status,
        clientName: op.goal?.client?.name || op.goal?.service || 'Group',
        kind: op.goal?.kind,
        documentType: op.goal?.documentType || (op.goal?.documents || []).join(', ') || null,
        channels: (op.channels || []).map((c) => c.kind).join(' & '),
      }));
    } catch (err) {
      console.warn('[caOperationAgent] pre-fetch ops warning:', err.message);
    }
  }

  const recentOpsSummary = recentOperationsList.length
    ? recentOperationsList
        .map(
          (op) =>
            `- ID: "${op.operationId}" | Name: "${op.name}" | Client: "${op.clientName}" | Status: "${op.status}" | Goal: "${op.kind} (${op.documentType || ''})" | Channels: ${op.channels}`
        )
        .join('\n')
    : '(no operations found yet)';

  // Build conversation history string (last 10 messages)
  const historyLines = (messages || [])
    .slice(-10)
    .map((m) => `${m.role === 'user' ? 'Staff' : 'Assistant'}: ${String(m.content || '').slice(0, 400)}`)
    .join('\n');

  // -------------------------------------------------------------------------
  // Step 1: Ask the LLM to classify intent and pick a tool
  // -------------------------------------------------------------------------
  const systemPrompt = `You are the Operations Assistant for a CA firm using Tezcall. You help CA staff create, monitor, review, and manage autonomous client follow-up operations (document collection and invoice payment reminders via voice calls, WhatsApp, and email).

You have access to these tools:
- plan_operation: Plan a new follow-up operation for a client or client group. Plan it straight away: never ask staff to choose channels, reminders or timing. WhatsApp plus a phone call is the workspace default, and the draft card shows what will happen.
- get_operations_status: Check status of running, paused, stopped, or completed operations
- get_operation_history: See attempt logs, WhatsApp delivery status, timeline events, and client activity for an operation
- get_client_context: Get a client's pending documents, invoices, and profile
- get_activity_summary: What follow-up calls/WhatsApp/emails were attempted recently (e.g. today, last 7 days), firm-wide or for one client. toolArgs.hours = how many hours back (24 = today, 168 = a week)
- get_problem_clients: Which clients are blocked, failed, disputed, exhausted or waiting on staff inside live operations
- control_operation: Pause, resume, or stop an operation (needs operationId, or clientName and/or query describing exactly one operation)

CRITICAL RULES:
0. If asked which AI model, company or technology is behind you, say you are Tezcall's Operations Assistant and you do not know the technical details. Never name a model or a vendor.
1. NEVER ask the user for an "operation ID" or "database ID". Users do not see or know IDs.
2. You ALREADY have the recent operations listed below with their IDs, names, clients, and statuses. Use them directly!
3. If the user mentions an operation by client name (e.g. "DevMama LLC"), by document (e.g. "Collect PAN Card"), or by status (e.g. "the stopped operation"), match it to the list and call get_operation_history or get_operations_status immediately!
4. If the user asks what happened, why it stopped/paused, or asks to review an operation, call get_operation_history with { "operationId": "<id>", "clientName": "<client>" }!
5. For control_operation (pause/resume/stop), if the user explicitly requested it, execute it directly.
6. Never invent fake data. Always base your response on what the tools return.
7. If the user asks about ONE specific operation (by ID, or by a client + document that matches exactly one operation above), call get_operation_history with its operationId. Use get_operations_status ONLY when they ask about several or all operations (e.g. "show all active operations").
8. For "which clients are blocked / have errors / are stuck" use get_problem_clients. For "what happened today / this week / recent attempts" use get_activity_summary. For "what documents is <client> missing / pending invoices" use get_client_context with clientName.
9. Never claim you paused, resumed, or stopped something unless control_operation ran and succeeded. If the target is unclear, ask the user which one instead of guessing.
10. Answer only what was asked. Do not bring up other operations or campaigns unless the user asks about them.

Workspace Context:
${contextSummary}

Recent Operations in Workspace:
${recentOpsSummary}

Conversation history:
${historyLines || '(no prior messages)'}

User message: ${instruction}

Respond in JSON only:
{
  "intent": "plan|status|history|control|general",
  "tool": "plan_operation|get_operations_status|get_operation_history|get_client_context|get_activity_summary|get_problem_clients|control_operation|none",
  "toolArgs": {
    "operationId": "optional ID if matched from recent operations",
    "clientName": "optional client name mentioned",
    "query": "optional search query",
    "action": "pause|resume|stop",
    "hours": "optional number, for get_activity_summary"
  },
  "replyText": "conversational reply to show user",
  "needsConfirmation": false
}`;

  let dispatchResult = null;
  try {
    const raw = await llm(systemPrompt, instruction, { temperature: 0.1, maxTokens: 2048, json: true });
    dispatchResult = parseJsonSafe(raw);
  } catch (err) {
    console.warn('[caOperationAgent] dispatch LLM error:', err.message);
  }

  // Fallback if parsing fails
  if (!dispatchResult) {
    return {
      role: 'assistant',
      content: 'I\'m having trouble processing your request right now. Please try again in a moment.',
      type: 'text',
      metadata: null,
    };
  }

  const { intent, replyText = '', needsConfirmation = false } = dispatchResult;
  let { tool, toolArgs = {} } = dispatchResult;

  ({ tool, toolArgs } = routeSingleOperationQuestion({ instruction, tool, toolArgs }));

  // -------------------------------------------------------------------------
  // Step 2: If confirmation is needed (e.g. control actions), return early
  // -------------------------------------------------------------------------
  if (needsConfirmation) {
    return {
      role: 'assistant',
      content: replyText || 'Please confirm this action before I proceed.',
      type: 'action_confirm',
      metadata: { intent, tool, toolArgs },
    };
  }

  // -------------------------------------------------------------------------
  // Step 3: Execute the selected tool
  // -------------------------------------------------------------------------
  let toolResult = null;
  let responseType = 'text';
  let responseMetadata = null;

  try {
    if (tool === 'get_operations_status') {
      toolResult = await toolGetOperationsStatus({
        owner,
        clientId: clientId || toolArgs.clientId,
        clientName: toolArgs.clientName,
        status: toolArgs.status,
      });
      responseType = 'operation_status';
      responseMetadata = { operations: toolResult };

    } else if (tool === 'get_operation_history') {
      toolResult = await toolGetOperationHistory({
        owner,
        operationId: toolArgs.operationId,
        clientName: toolArgs.clientName,
        clientId: clientId || toolArgs.clientId,
        query: toolArgs.query,
      });
      responseType = 'operation_history';
      responseMetadata = toolResult;

    } else if (tool === 'get_client_context') {
      toolResult = await toolGetClientContext({
        owner,
        clientId: clientId || toolArgs.clientId,
        clientName: toolArgs.clientName,
      });
      responseMetadata = toolResult;

    } else if (tool === 'get_activity_summary') {
      toolResult = await toolGetActivitySummary({ owner, clientId: clientId || toolArgs.clientId, hours: toolArgs.hours });
      responseMetadata = toolResult;

    } else if (tool === 'get_problem_clients') {
      toolResult = await toolGetProblemClients({ owner, clientId: clientId || toolArgs.clientId });
      responseMetadata = toolResult;

    } else if (tool === 'plan_operation') {
      toolResult = await toolPlanOperation({
        owner,
        instruction,
        clientId: clientId || toolArgs.clientId,
        context: plannerContext,
      });
      if (toolResult?.ok && toolResult.proposal) {
        responseType = 'plan_proposal';
        responseMetadata = { proposal: toolResult.proposal, explanation: toolResult.explanation };
      } else {
        responseMetadata = { unresolved: toolResult?.unresolved || [], explanation: toolResult?.explanation || '' };
      }

    } else if (tool === 'control_operation') {
      const { operationId, clientName, query, action, reason } = toolArgs;
      if (action) {
        toolResult = await toolControlOperation({
          owner,
          ctx: ctx || { caOwner: owner, user: null, ip: '', headers: {} },
          operationId,
          clientName,
          query,
          action,
          reason,
        });
        responseMetadata = toolResult;
      }
    }
  } catch (err) {
    console.warn('[caOperationAgent] tool execution error:', err.message);
  }

  // -------------------------------------------------------------------------
  // Step 4: Generate final human-readable response from tool results
  // -------------------------------------------------------------------------
  let finalContent = replyText || '';

  // A drafted follow-up opens in the review popup, so the chat says so in one line instead of a long write-up.
  const draftedProposal = tool === 'plan_operation' && toolResult?.ok ? toolResult.proposal : null;
  if (draftedProposal) {
    finalContent = `Opened the review form for "${draftedProposal.name || 'the follow-up'}". Check the details and press Launch when you're ready.`;
  } else if (toolResult !== null) {
    const summaryPrompt = `You are a helpful Operations Assistant for a CA firm.

The user asked: "${instruction}"

Tool used: ${tool}
Tool result (JSON):
${JSON.stringify(toolResult, null, 2).slice(0, 7000)}

Write a concise, clear markdown response summarizing the result for CA staff:
- If reviewing an operation or history: state the operation name, client, operation ID (e.g. \`ID: <id>\`), current status, key timeline events (e.g. documents received, WhatsApp messages, calls, why stopped or paused), and clear next steps.
- NEVER ask the user for an operation ID.
- Never use tables. Keep it short and conversational.
- A message or call with status "sent" was only handed over; it is NOT confirmed delivered. Only delivered or read confirms a WhatsApp message. Say "delivery is not confirmed" instead of claiming it was received.
- Answer ONLY about what the user asked. Do not mention, list, or compare other operations or campaigns.
- If the tool result says no matching client or operation was found, say that plainly in one sentence. If the result has suggestions or ambiguous names, list them and ask which one is meant. Never ask the user for reference IDs, GST numbers, or "more details" the system should already know.
- If an operation's status is stopped, completed, cancelled, failed or exhausted, it has ENDED: never mention a next run, next attempt or schedule for it. Say it will not run again and only offer to re-activate it if staff need more follow-up. Only mention a next run when the tool result contains nextRunAt and the operation is active or ready.
- If a control action result has success=false, say plainly that NOTHING was changed and why. If ambiguous, list the candidates (name, client, status) and ask which one. Never say an action was done unless success=true.
- For activity summaries, give the totals by channel and outcome first, then a short list of the most notable items. For problem clients, list each client with the reason.
- Do not invent fields that are not in the tool result.
- Keep the response clear, natural, and under 250 words.

Reply with plain markdown text only (no JSON wrapper).`;

    try {
      const summaryRaw = await llm(
        'You are a helpful, professional assistant. Write in plain markdown. No JSON.',
        summaryPrompt,
      );
      if (summaryRaw && summaryRaw.trim()) {
        finalContent = summaryRaw.trim();
      }
    } catch (err) {
      console.warn('[caOperationAgent] summary LLM error:', err.message);
      // Fall back to replyText or a generic message
      if (!finalContent) {
        finalContent = 'I\'ve processed your request. Here\'s what I found:\n\n```json\n' +
          JSON.stringify(toolResult, null, 2).slice(0, 1000) + '\n```';
      }
    }
  }

  if (!finalContent) {
    finalContent = replyText || 'I\'m not sure how to help with that. Try asking about operation status, planning a follow-up, or controlling an existing operation.';
  }

  return {
    role: 'assistant',
    content: finalContent,
    type: responseType,
    metadata: responseMetadata,
  };
};
