import axios from "axios";
import mongoose from "mongoose";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import Flow from "../models/Flow.js";
import VectorStore from "../models/VectorStore.js";
import KnowledgeBase from "../models/KnowledgeBase.js";
import cloudinary from "../config/cloudinary.js";
import { agentServiceUrl } from '../config/agentService.js';
import { debitSandboxMessage, SANDBOX_MESSAGE_PAISE } from './billingController.js';
import BillingWallet from '../models/BillingWallet.js';

// Proxies to the python Teach API (split + confirm). Every route verifies the
// caller owns the flow first — python trusts node for tenancy here.
const checkOwnership = async (userId, flowId) => {
  if (!mongoose.Types.ObjectId.isValid(flowId)) {
    throw new ErrorHandler(404, 'Agent not found');
  }
  const flow = await Flow.findOne({ _id: flowId, user_id: userId }).select('_id');
  if (!flow) throw new ErrorHandler(404, 'Agent not found or access denied');
};

export const teachSplit = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  const { text } = req.body || {};
  if (!text || !String(text).trim()) throw new ErrorHandler(400, 'text is required');
  await checkOwnership(req.user._id, flowId);

  const resp = await axios.post(
    `${agentServiceUrl()}/v1/flows/${flowId}/teach`,
    { text: String(text).slice(0, 4000) },
    { timeout: 90000, validateStatus: false }
  );
  if (resp.status !== 200) {
    throw new ErrorHandler(resp.status, resp.data?.detail || 'Training split failed');
  }
  res.json({ success: true, data: resp.data });
});

export const teachConfirm = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  const { rules } = req.body || {};
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new ErrorHandler(400, 'rules must be a non-empty array');
  }
  await checkOwnership(req.user._id, flowId);

  const resp = await axios.post(
    `${agentServiceUrl()}/v1/flows/${flowId}/teach/confirm`,
    { rules: rules.map(r => String(r).slice(0, 280)).slice(0, 50) },
    { timeout: 30000, validateStatus: false }
  );
  if (resp.status !== 200) {
    throw new ErrorHandler(resp.status, resp.data?.detail || 'Could not save rules');
  }
  res.json({ success: true, data: resp.data });
});

export const getRules = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  await checkOwnership(req.user._id, flowId);
  const flow = await Flow.findById(flowId).select('global_settings.agent_rules global_settings.training_facts global_settings.global_prompt global_settings.llm global_settings.realtime').lean();
  const gs = flow?.global_settings ?? {};
  const llmProvider = String(gs.llm?.provider || '').toLowerCase();
  const rtProvider = String(gs.realtime?.provider || '').toLowerCase();
  res.json({
    success: true,
    data: {
      rules: gs.agent_rules ?? [],
      facts: gs.training_facts ?? [],
      meta: {
        hasPrompt: String(gs.global_prompt || '').trim().length > 0,
        hasLlm: (['openai', 'groq', 'google'].includes(llmProvider) && !!gs.llm?.api_key)
          || (['google', 'openai'].includes(rtProvider) && !!gs.realtime?.api_key),
      },
    },
  });
});

export const sandboxChat = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  const message = String(req.body?.message || '').trim();
  if (!message) throw new ErrorHandler(400, 'message is required');
  await checkOwnership(req.user._id, flowId);

  const history = Array.isArray(req.body?.history)
    ? req.body.history.slice(-10).map((turn) => ({
        role: String(turn?.role || 'user').toLowerCase().startsWith('agent') ? 'agent' : 'user',
        text: String(turn?.text || '').trim().slice(0, 500),
      })).filter((turn) => turn.text)
    : [];

  // 0.1 credits/message: refuse upfront when the wallet cannot cover it.
  const wallet = await BillingWallet.findOne({ owner: req.user._id }).select('balancePaise').lean();
  if ((wallet?.balancePaise ?? 0) < SANDBOX_MESSAGE_PAISE) {
    throw new ErrorHandler(402, 'Insufficient credits. Top up to use Try-it messages.');
  }
  const resp = await axios.post(
    `${agentServiceUrl()}/v1/flows/${flowId}/chat`,
    { message: message.slice(0, 2000), history },
    { timeout: 90000, validateStatus: false }
  );
  if (resp.status !== 200) {
    throw new ErrorHandler(resp.status, resp.data?.detail || 'Sandbox reply failed');
  }
  try {
    await debitSandboxMessage({ owner: req.user._id, flowId, chars: message.length });
  } catch (error) {
    console.error('[sandbox] post-reply debit failed:', error.message);
  }
  res.json({ success: true, data: resp.data });
});

const proxyTeach = async (method, flowId, path, body, params, timeout) => {
  const resp = await axios({
    method,
    url: `${agentServiceUrl()}/v1/flows/${flowId}${path}`,
    data: body,
    params,
    timeout,
    validateStatus: false,
  });
  return resp;
};

const teachError = (resp, fallback) => {
  throw new ErrorHandler(resp.status, resp.data?.detail || fallback);
};

export const listGaps = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  await checkOwnership(req.user._id, flowId);
  const resp = await proxyTeach('get', flowId, '/gaps', undefined, undefined, 30000);
  if (resp.status !== 200) teachError(resp, 'Could not load knowledge gaps');
  res.json({ success: true, data: resp.data });
});

export const mineGaps = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  await checkOwnership(req.user._id, flowId);
  const resp = await proxyTeach('post', flowId, '/gaps/mine', {}, { limit: 50 }, 120000);
  if (resp.status !== 200) teachError(resp, 'Gap mining failed');
  res.json({ success: true, data: resp.data });
});

export const dismissGap = ErrorWrapper(async (req, res) => {
  const { flowId, gapId } = req.params;
  await checkOwnership(req.user._id, flowId);
  const resp = await proxyTeach('post', flowId, `/gaps/${gapId}/dismiss`, {}, undefined, 30000);
  if (resp.status !== 200) teachError(resp, 'Could not dismiss gap');
  res.json({ success: true, data: resp.data });
});

const NOTES_FILENAME = 'training-notes.txt';

// Approved facts land in the agent's ALREADY-BOUND knowledge base as a
// training-notes doc, then the existing vectorize pipeline re-indexes.
// No new storage: notes merge with the previous version in place.
export const saveFacts = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  const { facts } = req.body || {};
  const clean = [...new Set((Array.isArray(facts) ? facts : []).map(f => String(f).trim()).filter(Boolean))].slice(0, 50);
  if (clean.length === 0) throw new ErrorHandler(400, 'facts must be a non-empty array');

  await checkOwnership(req.user._id, flowId);
  const flow = await Flow.findById(flowId).select('global_settings.vector_store_id global_settings.training_facts').lean();
  const existingFacts = flow?.global_settings?.training_facts ?? [];
  const mergedFacts = [...new Set([...existingFacts, ...clean])].slice(-200);
  await Flow.updateOne(
    { _id: flowId, user_id: req.user._id },
    { $set: { 'global_settings.training_facts': mergedFacts } }
  );
  const ref = flow?.global_settings?.vector_store_id;
  // Structured facts are the source of truth. Vector indexing is an optional
  // semantic-search enhancement, so training works before a KB is connected.
  if (!ref) return res.json({ success: true, data: { saved: clean.length, indexed: false } });
  // The builder stores either a vectorstores _id or a knowledgebases _id.
  let store = null;
  if (mongoose.Types.ObjectId.isValid(ref)) {
    store = await VectorStore.findOne({ _id: ref, owner: req.user._id });
    if (!store) {
      store = await VectorStore.findOne({ knowledgeBase_id: ref, owner: req.user._id });
    }
  } else {
    store = await VectorStore.findOne({ owner: req.user._id, $or: [{ store_id: ref }, { name: ref }] });
  }
  if (!store || !store.knowledgeBase_id) {
    throw new ErrorHandler(404, 'Vector store not found. Create one for this knowledge base first (Knowledge Base page, Store).');
  }
  const kb = await KnowledgeBase.findOne({ _id: store.knowledgeBase_id, owner: req.user._id });
  if (!kb) throw new ErrorHandler(404, 'Knowledge base not found.');

  // Merge with the previous notes version, if any.
  let previous = '';
  const existing = (kb.documents || []).find(d => d.filename === NOTES_FILENAME);
  if (existing?.filepath) {
    try {
      const dl = await axios.get(existing.filepath, { responseType: 'text', timeout: 30000 });
      previous = typeof dl.data === 'string' ? dl.data : '';
    } catch { /* start fresh on download failure */ }
  }
  const stamp = new Date().toISOString().split('T')[0];
  const merged = `${previous}${previous && !previous.endsWith('\n') ? '\n' : ''}\n## Taught ${stamp}\n${clean.map(f => `- ${f}`).join('\n')}\n`;

  const dataURI = `data:text/plain;base64,${Buffer.from(merged, 'utf8').toString('base64')}`;
  const uploaded = await cloudinary.uploader.upload(dataURI, {
    folder: 'knowledge-base-docs',
    public_id: `training-notes-${store.knowledgeBase_id}`,
    resource_type: 'raw',
    format: 'txt',
    overwrite: true,
  });

  if (existing) {
    existing.filepath = uploaded.secure_url;
    existing.public_id = uploaded.public_id;
    existing.fileSize = Buffer.byteLength(merged, 'utf8');
  } else {
    kb.documents.push({
      filename: NOTES_FILENAME,
      filepath: uploaded.secure_url,
      public_id: uploaded.public_id,
      fileSize: Buffer.byteLength(merged, 'utf8'),
      fileType: 'text/plain',
    });
  }
  await kb.save();

  // Re-index through the existing pipeline (same call as store creation).
  try {
    const resp = await axios.post(
      `${agentServiceUrl()}/vector_stores/${store._id}/vectorize`,
      { api_key: store.api_key },
      { timeout: 300000, validateStatus: false }
    );
    if (resp.status !== 200) {
      return res.json({ success: true, data: { saved: clean.length, indexed: false, warning: 'Facts saved; semantic indexing is pending.' } });
    }
  } catch (error) {
    // The structured facts are already committed and remain available to the
    // runtime tool. A temporary vector service outage must not lose training.
    console.warn(`[Training] Vector indexing deferred for ${flowId}: ${error.message}`);
    return res.json({ success: true, data: { saved: clean.length, indexed: false, warning: 'Facts saved; semantic indexing is pending.' } });
  }
  res.json({ success: true, data: { saved: clean.length, indexed: true } });
});
