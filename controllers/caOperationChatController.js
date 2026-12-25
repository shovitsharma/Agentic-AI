import mongoose from 'mongoose';
import CaOperationChatSession from '../models/CaOperationChatSession.js';
import { runAgentTurnSmart } from '../services/caAgent/index.js';
import { loadPlannerContext } from '../services/caOperationPlanner.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import CaClient from '../models/CaClient.js';

const MAX_MESSAGES = 100;

const validId = (value) => {
  if (!mongoose.isValidObjectId(value)) throw new ErrorHandler(400, 'Invalid ID');
  return new mongoose.Types.ObjectId(value);
};

const serializeSession = (session) => ({
  _id: String(session._id),
  clientId: session.clientId ? String(session.clientId) : null,
  title: session.title,
  messages: (session.messages || []).map((m) => ({
    _id: String(m._id),
    role: m.role,
    content: m.content,
    type: m.type || 'text',
    metadata: m.metadata || null,
    createdAt: m.createdAt,
  })),
  activeOperationId: session.activeOperationId ? String(session.activeOperationId) : null,
  status: session.status,
  lastMessageAt: session.lastMessageAt,
  updatedAt: session.updatedAt,
});

const DEFAULT_TITLES = ['Operations Assistant', 'Operations Chat'];
const isDefaultTitle = (title) => !title || DEFAULT_TITLES.includes(title) || title.endsWith(' Operations');

const titleFromMessage = (text) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > 60 ? `${clean.slice(0, 57)}...` : clean;
};

const serializeSessionSummary = (session) => {
  const messages = session.messages || [];
  const lastText = [...messages].reverse().find((m) => m.content)?.content || '';
  return {
    _id: String(session._id),
    clientId: session.clientId ? String(session.clientId) : null,
    title: session.title,
    preview: lastText.replace(/\s+/g, ' ').slice(0, 100),
    messageCount: messages.length,
    status: session.status,
    lastMessageAt: session.lastMessageAt || session.updatedAt,
    updatedAt: session.updatedAt,
  };
};

// Shared: resolve clientId from query or body, validate it and confirm scope access.
const resolveClientId = async (req, rawClientId) => {
  if (!rawClientId) return null;
  const clientId = validId(rawClientId);
  const client = await CaClient.findOne({
    _id: clientId,
    owner: req.caOwner,
    archivedAt: null,
    ...req.caClientScope,
  }).select('_id name').lean();
  if (!client) throw new ErrorHandler(404, 'Client not found in your workspace scope');
  return { clientId, clientName: client.name };
};

// Shared: find or create an active session for the given owner + clientId.
const findOrCreateSession = async ({ owner, clientId, branchId, clientName }) => {
  let session = await CaOperationChatSession
    .findOne({ owner, clientId: clientId || null, status: 'active' })
    .sort({ updatedAt: -1 });

  if (!session) {
    const title = clientName ? `${clientName} Operations` : 'Operations Assistant';
    session = await CaOperationChatSession.create({
      owner,
      clientId: clientId || null,
      branchId: branchId || null,
      title,
      messages: [],
      status: 'active',
    });
  }

  return session;
};

// GET /operations/chat/session
export const getOperationChatSession = async (req, res) => {
  const rawClientId = req.query.clientId || null;
  const resolved = await resolveClientId(req, rawClientId);
  const clientId = resolved?.clientId || null;
  const clientName = resolved?.clientName || null;

  const session = await findOrCreateSession({
    owner: req.caOwner,
    clientId,
    branchId: req.user?.caBranchId || null,
    clientName,
  });

  res.json({ success: true, data: { session: serializeSession(session) } });
};

// POST /operations/chat
export const postOperationChatMessage = async (req, res) => {
  const rawMessage = String(req.body?.message || '').trim();
  if (rawMessage.length < 2) throw new ErrorHandler(400, 'Message must be at least 2 characters');
  if (rawMessage.length > 2000) throw new ErrorHandler(400, 'Message must be 2000 characters or fewer');

  const rawClientId = req.body?.clientId || null;
  const resolved = await resolveClientId(req, rawClientId);
  const clientId = resolved?.clientId || null;
  const clientName = resolved?.clientName || null;

  // Accept explicit sessionId from body for session continuity, else find/create
  let session;
  if (req.body?.sessionId && mongoose.isValidObjectId(req.body.sessionId)) {
    session = await CaOperationChatSession.findOne({
      _id: validId(req.body.sessionId),
      owner: req.caOwner,
      status: { $ne: 'deleted' },
    });
    if (!session) throw new ErrorHandler(404, 'Chat session not found');
    if (session.status !== 'active') session.status = 'active';
  } else {
    session = await findOrCreateSession({
      owner: req.caOwner,
      clientId,
      branchId: req.user?.caBranchId || null,
      clientName,
    });
  }

  if (session.messages.length >= MAX_MESSAGES) {
    throw new ErrorHandler(400, 'Start a new conversation to continue');
  }

  // Append the user message
  const isFirstUserMessage = !session.messages.some((m) => m.role === 'user');
  session.messages.push({ role: 'user', content: rawMessage, type: 'text' });
  if (isFirstUserMessage && isDefaultTitle(session.title)) {
    session.title = titleFromMessage(rawMessage) || session.title;
  }

  let agentReply;
  try {
    const plannerContext = await loadPlannerContext({
      owner: req.caOwner,
      clientScope: req.caClientScope,
      targetClientId: clientId || null,
    });

    agentReply = await runAgentTurnSmart({
      owner: req.caOwner,
      branchId: req.user?.caBranchId || null,
      clientId: clientId || null,
      messages: session.messages,
      instruction: rawMessage,
      plannerContext,
      ctx: { caOwner: req.caOwner, user: req.user, ip: req.ip, headers: req.headers },
      scope: { clientScope: req.caClientScope, scopedClientIds: req.caScopedClientIds },
      sessionContext: session.context || null,
    });
  } catch (err) {
    console.error('[caOperationChat] agent error:', err?.message || err);
    agentReply = { role: 'assistant', content: 'I ran into an issue. Please try again.', type: 'text' };
  }

  const { sessionContext, ...replyMessage } = agentReply;
  if (sessionContext) session.context = sessionContext;
  if (typeof replyMessage.content === 'string' && replyMessage.content.length > 7800) {
    replyMessage.content = `${replyMessage.content.slice(0, 7799)}…`; // the message schema rejects longer text
  }
  session.messages.push(replyMessage);
  session.lastMessageAt = new Date();
  await session.save();

  const serialized = serializeSession(session);
  res.json({
    success: true,
    data: {
      reply: serialized.messages.at(-1),
      session: serialized,
    },
  });
};

// POST /operations/chat/clear  (starts a new conversation; the old one stays in history)
export const clearOperationChatSession = async (req, res) => {
  const rawClientId = req.body?.clientId || null;
  const resolved = await resolveClientId(req, rawClientId);
  const clientId = resolved?.clientId || null;
  const clientName = resolved?.clientName || null;

  // Reuse an existing empty conversation instead of piling up blank ones
  const empty = await CaOperationChatSession.findOne({
    owner: req.caOwner,
    clientId,
    status: 'active',
    'messages.0': { $exists: false },
  }).sort({ updatedAt: -1 });
  if (empty) {
    empty.updatedAt = new Date();
    await empty.save();
    return res.json({ success: true, data: { session: serializeSession(empty) } });
  }

  const title = clientName ? `${clientName} Operations` : 'Operations Assistant';
  const newSession = await CaOperationChatSession.create({
    owner: req.caOwner,
    clientId,
    branchId: req.user?.caBranchId || null,
    title,
    messages: [],
    status: 'active',
  });

  res.json({ success: true, data: { session: serializeSession(newSession) } });
};

// GET /operations/chat/sessions  (conversation history, newest first)
export const listOperationChatSessions = async (req, res) => {
  const resolved = await resolveClientId(req, req.query.clientId || null);
  const clientId = resolved?.clientId || null;

  const sessions = await CaOperationChatSession.find({
    owner: req.caOwner,
    clientId,
    status: { $ne: 'deleted' },
    'messages.0': { $exists: true },
  })
    .sort({ lastMessageAt: -1, updatedAt: -1 })
    .limit(50)
    .lean();

  res.json({ success: true, data: { sessions: sessions.map(serializeSessionSummary) } });
};

// GET /operations/chat/sessions/:id
export const getOperationChatSessionById = async (req, res) => {
  const session = await CaOperationChatSession.findOne({
    _id: validId(req.params.id),
    owner: req.caOwner,
    status: { $ne: 'deleted' },
  });
  if (!session) throw new ErrorHandler(404, 'Conversation not found');
  res.json({ success: true, data: { session: serializeSession(session) } });
};

// DELETE /operations/chat/sessions/:id  (hides it from history)
export const deleteOperationChatSession = async (req, res) => {
  const session = await CaOperationChatSession.findOne({
    _id: validId(req.params.id),
    owner: req.caOwner,
    status: { $ne: 'deleted' },
  });
  if (!session) throw new ErrorHandler(404, 'Conversation not found');
  session.status = 'deleted';
  await session.save();
  res.json({ success: true, data: { deleted: true } });
};
