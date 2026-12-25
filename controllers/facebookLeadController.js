import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import Flow from '../models/Flow.js';
import FacebookLeadConnection from '../models/FacebookLeadConnection.js';
import FacebookAdMapping from '../models/FacebookAdMapping.js';
import FacebookLeadEvent from '../models/FacebookLeadEvent.js';
import User from '../models/User.js';
import CallLog from '../models/CallLogs.js';
import { encryptSecret, decryptSecret } from '../utils/vaultCrypto.js';
import { fbLeadQueue } from '../config/queue.js';
import * as facebookService from '../services/facebookService.js';

const graph = 'https://graph.facebook.com/v24.0';
const SCOPES = 'leads_retrieval,pages_show_list,pages_manage_ads,pages_manage_metadata,business_management,ads_read';
const webhookUrl = () => process.env.FB_LEAD_WEBHOOK_URL || `${String(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/facebook-leads/webhook`;
const callbackUrl = () => `${String(process.env.PUBLIC_API_URL || '').replace(/\/$/, '')}/api/facebook-leads/callback`;

const ownedFlow = async (userId, flowId) => {
  if (!mongoose.Types.ObjectId.isValid(flowId)) throw new ErrorHandler(404, 'Employee not found');
  const flow = await Flow.findOne({ _id: flowId, user_id: userId }).select('_id flow_id paused user_id').lean();
  if (!flow) throw new ErrorHandler(404, 'Employee not found');
  return flow;
};

const ownedConnection = async (userId, connectionId) => {
  if (!mongoose.Types.ObjectId.isValid(connectionId)) throw new ErrorHandler(404, 'Connection not found');
  const connection = await FacebookLeadConnection.findOne({ _id: connectionId, owner: userId });
  if (!connection) throw new ErrorHandler(404, 'Connection not found');
  return connection;
};

const publicConnection = (connection) => ({
  id: String(connection?._id || ''),
  connected: Boolean(connection),
  page_id: connection?.page_id || '',
  page_name: connection?.page_name || '',
  form_ids: connection?.form_ids || [],
  ad_account_ids: connection?.ad_account_ids || [],
  default_flow: connection?.default_flow ? String(connection.default_flow) : '',
  enabled: connection?.enabled !== false,
  last_validated_at: connection?.last_validated_at || null,
  webhook_url: webhookUrl(),
  webhook_configured: Boolean(process.env.FB_LEAD_VERIFY_TOKEN),
});

const requireFbEnv = () => {
  if (!process.env.FB_APP_ID || !process.env.FB_APP_SECRET) {
    throw new ErrorHandler(503, 'Facebook App credentials (FB_APP_ID / FB_APP_SECRET) are not configured on the server');
  }
  if (!process.env.PUBLIC_API_URL && !process.env.FB_LEAD_WEBHOOK_URL) {
    throw new ErrorHandler(503, 'PUBLIC_API_URL is not configured on the server');
  }
};

// --- OAuth login (client logs in with their own Facebook, we take tokens) ---

export const getFacebookAuthUrl = ErrorWrapper(async (req, res) => {
  requireFbEnv();
  const state = jwt.sign({ o: String(req.user._id) }, process.env.ACCESS_TOKEN_KEY, { expiresIn: '10m' });
  const params = new URLSearchParams({
    client_id: process.env.FB_APP_ID,
    redirect_uri: callbackUrl(),
    scope: SCOPES,
    response_type: 'code',
    auth_type: 'rerequest',
    state,
  });
  res.json({ success: true, data: { auth_url: `https://www.facebook.com/v24.0/dialog/oauth?${params.toString()}` } });
});

const popupHtml = (message) => `<!doctype html><html><body><script>
window.opener && window.opener.postMessage(${JSON.stringify(message)}, '*');
window.close();
</script><p style="font-family:sans-serif;text-align:center;margin-top:40px">You can close this window.</p></body></html>`;

// Multi-page picker rendered INSIDE the popup: the opener tab may be gone
// (popup blockers, closed tab), which used to strand the flow with nothing
// saved. This page completes linking on its own via the signed oauth_session.
const popupPickHtml = (pages, oauthSession) => `<!doctype html><html><body style="font-family:sans-serif;max-width:480px;margin:40px auto;padding:0 16px">
<h3 style="margin:0 0 8px">Choose the Page to link</h3>
<p style="color:#555;font-size:14px">Each connection links one Page. Repeat Connect for more Pages.</p>
<div id="list">${pages.map((p) => `<button data-id="${p.id}" style="display:block;width:100%;text-align:left;margin:8px 0;padding:12px;border:1px solid #ddd;border-radius:10px;background:#fff;cursor:pointer;font-size:15px">${String(p.name || 'Untitled page').replace(/</g, '&lt;')}</button>`).join('')}</div>
<p id="msg" style="font-size:14px"></p>
<script>
const session = ${JSON.stringify(oauthSession)};
const done = (ok, text, pageId, pageName) => {
  document.getElementById('msg').innerHTML = (ok ? '<b style=color:green>' : '<b style=color:red>') + text + '</b><br><br>You can close this window and return to Integrations.';
  try { window.opener && window.opener.postMessage(ok ? { type: 'FB_INTEGRATION_SUCCESS', pageId, pageName } : { type: 'FB_OAUTH_ERROR', error: text }, '*'); } catch (e) {}
};
document.querySelectorAll('#list button').forEach((btn) => btn.addEventListener('click', async () => {
  btn.disabled = true;
  document.getElementById('msg').textContent = 'Linking…';
  try {
    const res = await fetch('/api/facebook-leads/select-page', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oauth_session: session, page_id: btn.dataset.id }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || ('Failed (' + res.status + ')'));
    done(true, 'Connected: ' + (body.data?.page_name || btn.textContent), String(body.data?.page_id || btn.dataset.id), body.data?.page_name || '');
  } catch (err) { done(false, String((err && err.message) || 'Could not link page')); btn.disabled = false; }
}));
</script></body></html>`;

export const handleFacebookCallback = ErrorWrapper(async (req, res) => {
  try {
    requireFbEnv();
    if (req.query.error) return res.status(400).send(popupHtml({ type: 'FB_OAUTH_ERROR', error: String(req.query.error_description || req.query.error) }));
    const { code, state } = req.query;
    if (!code || !state) return res.status(400).send(popupHtml({ type: 'FB_OAUTH_ERROR', error: 'Missing code or state' }));
    let owner;
    try {
      ({ o: owner } = jwt.verify(String(state), process.env.ACCESS_TOKEN_KEY));
    } catch {
      return res.status(400).send(popupHtml({ type: 'FB_OAUTH_ERROR', error: 'Login session expired. Please try again.' }));
    }
    const shortLived = await facebookService.exchangeCodeForToken(String(code), callbackUrl());
    const longLived = await facebookService.exchangeUserToken(shortLived);
    const pages = await facebookService.getPages(longLived);
    if (pages.length === 0) {
      return res.status(400).send(popupHtml({ type: 'FB_OAUTH_ERROR', error: 'No Facebook Pages found for this account.' }));
    }
    if (pages.length === 1) {
      await connectPage(owner, pages[0].id, pages[0].name, pages[0].access_token, longLived);
      console.log(`[Facebook] auto-linked page ${pages[0].id} for owner ${owner}`);
      return res.send(popupHtml({ type: 'FB_INTEGRATION_SUCCESS', pageName: pages[0].name, pageId: String(pages[0].id) }));
    }
    const oauthSession = jwt.sign({ o: String(owner), t: longLived }, process.env.ACCESS_TOKEN_KEY, { expiresIn: '15m' });
    console.log(`[Facebook] ${pages.length} pages for owner ${owner} — picker rendered`);
    // Picker lives in the popup itself (works even if the opener tab is gone);
    // postMessage stays as the fast path when the opener is alive.
    res.send(popupPickHtml(
      pages.map((page) => ({ id: String(page.id), name: page.name || 'Untitled page' })),
      oauthSession,
    ));
    return;
  } catch (error) {
    console.error(`[Facebook] callback failed: ${String(error.message || error).slice(0, 200)}`);
    return res.status(500).send(popupHtml({ type: 'FB_OAUTH_ERROR', error: String(error.message || 'Facebook login failed').slice(0, 300) }));
  }
});

const connectPage = async (owner, pageId, pageName, pageAccessToken, userAccessToken) => {
  if (!pageAccessToken) throw new ErrorHandler(400, 'Facebook did not grant access to this Page');
  await facebookService.subscribeApp(String(pageId), pageAccessToken);
  const connection = await FacebookLeadConnection.findOneAndUpdate(
    { owner, page_id: String(pageId) },
    {
      owner, page_id: String(pageId), page_name: pageName || '',
      access_token: encryptSecret(pageAccessToken),
      user_access_token: userAccessToken ? encryptSecret(userAccessToken) : '',
      enabled: true, last_validated_at: new Date(),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  // A page moved between workspaces must not stay live in two places: the
  // webhook resolves page_id-only, so retire other owners' stale links or
  // their leads would misattribute (or vanish on leadgen dedupe).
  const retired = await FacebookLeadConnection.updateMany(
    { page_id: String(pageId), enabled: true, owner: { $ne: owner } },
    { $set: { enabled: false } }
  );
  if (retired.modifiedCount > 0) {
    console.warn(`[Facebook] Retired ${retired.modifiedCount} stale link(s) for page ${pageId} after connect by ${owner}.`);
  }
  return connection;
};

export const selectFacebookPage = ErrorWrapper(async (req, res) => {
  requireFbEnv();
  const { oauth_session, page_id } = req.body || {};
  if (!oauth_session || !page_id) throw new ErrorHandler(400, 'oauth_session and page_id are required');
  let session;
  try {
    session = jwt.verify(String(oauth_session), process.env.ACCESS_TOKEN_KEY);
  } catch {
    throw new ErrorHandler(400, 'Login session expired. Please connect again.');
  }
  if (req.user?._id && String(session.o) !== String(req.user._id)) throw new ErrorHandler(403, 'Login session does not belong to this workspace');
  const owner = req.user?._id ? String(req.user._id) : String(session.o);
  const pages = await facebookService.getPages(session.t);
  const page = pages.find((candidate) => String(candidate.id) === String(page_id));
  if (!page) throw new ErrorHandler(404, 'Page not found in your Facebook account');
  const connection = await connectPage(owner, page.id, page.name, page.access_token, session.t);
  console.log(`[Facebook] linked page ${page.id} for owner ${owner}`);
  res.json({ success: true, data: publicConnection(connection) });
});

// --- Connections (global per workspace, not per employee) ---

export const listFacebookConnections = ErrorWrapper(async (req, res) => {
  const connections = await FacebookLeadConnection.find({ owner: req.user._id }).sort({ updatedAt: -1 }).lean();
  const counts = await FacebookAdMapping.aggregate([
    { $match: { owner: req.user._id } },
    { $group: { _id: '$page_id', count: { $sum: 1 } } },
  ]);
  const countByPage = new Map(counts.map((row) => [String(row._id), row.count]));
  res.json({
    success: true,
    data: connections.map((connection) => ({ ...publicConnection(connection), mapping_count: countByPage.get(String(connection.page_id)) || 0 })),
  });
});

// Legacy per-employee status endpoint, kept for the instant-leads screen.
export const getFacebookLeadStatus = ErrorWrapper(async (req, res) => {
  await ownedFlow(req.user._id, req.params.flowId);
  const connections = await FacebookLeadConnection.find({ owner: req.user._id }).sort({ updatedAt: -1 }).lean();
  const connection = connections.find((c) => String(c.default_flow) === String(req.params.flowId)) || connections[0];
  res.json({ success: true, data: publicConnection(connection || null) });
});

// Legacy token-paste endpoint: retired in favour of Facebook Login.
export const connectFacebookLeadAds = ErrorWrapper(async () => {
  throw new ErrorHandler(410, 'Token setup is retired. Please use "Connect with Facebook" on the Integrations page.');
});

export const disconnectFacebookLeadAds = ErrorWrapper(async (req, res) => {
  const connection = await ownedConnection(req.user._id, req.params.connectionId);
  await FacebookAdMapping.deleteMany({ owner: req.user._id, page_id: connection.page_id });
  await FacebookLeadConnection.deleteOne({ _id: connection._id });
  res.json({ success: true, data: { connected: false } });
});

export const setFacebookDefaultFlow = ErrorWrapper(async (req, res) => {
  const connection = await ownedConnection(req.user._id, req.params.connectionId);
  const { flow_id } = req.body || {};
  if (!flow_id) throw new ErrorHandler(400, 'flow_id is required');
  await ownedFlow(req.user._id, flow_id);
  connection.default_flow = flow_id;
  await connection.save();
  res.json({ success: true, data: publicConnection(connection) });
});

// --- Pickers for the mapping UI ---

export const listFacebookPages = ErrorWrapper(async (req, res) => {
  const connection = await ownedConnection(req.user._id, req.query.connection_id);
  const userToken = connection.user_access_token ? decryptSecret(connection.user_access_token) : '';
  if (!userToken) throw new ErrorHandler(400, 'No Facebook user session. Please reconnect with Facebook Login.');
  const pages = await facebookService.getPages(userToken);
  res.json({ success: true, data: pages.map((page) => ({ id: String(page.id), name: page.name || 'Untitled page' })) });
});

export const listFacebookForms = ErrorWrapper(async (req, res) => {
  const connection = await ownedConnection(req.user._id, req.query.connection_id);
  const forms = await facebookService.getLeadGenForms(connection.page_id, decryptSecret(connection.access_token));
  res.json({ success: true, data: forms });
});

// 5-min ads cache per connection: fan-out across many ad accounts is slow,
// and ads barely change minute to minute. Bypassed on explicit account pick.
const fbAdsCache = new Map();
const FB_ADS_CACHE_TTL_MS = 5 * 60 * 1000;

export const listFacebookAds = ErrorWrapper(async (req, res) => {
  const connection = await ownedConnection(req.user._id, req.query.connection_id);
  const userToken = connection.user_access_token ? decryptSecret(connection.user_access_token) : '';
  if (!userToken) throw new ErrorHandler(400, 'No Facebook user session. Please reconnect with Facebook Login.');
  const pageId = connection.page_id ? String(connection.page_id) : null;

  const cacheKey = `${req.user._id}:${connection._id}`;
  const wanted = req.query.ad_account_id ? String(req.query.ad_account_id) : null;

  // Serve from cache if available and not explicitly requesting a different account
  if (!wanted) {
    const cached = fbAdsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now() && Array.isArray(cached.data?.ads) && cached.data.ads.length > 0) {
      return res.json({ success: true, data: cached.data });
    }
  }

  const accounts = await facebookService.getAdAccountsWithBusiness(userToken);
  if (accounts.length === 0) {
    return res.json({ success: true, data: { accounts: [], ads: [], requiresAdsRead: true } });
  }

  const clean = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
  const pageName = clean(connection.page_name);

  // Score accounts to prioritize the ones most likely to hold this Page's ads
  let targetAccounts = accounts;
  if (wanted) {
    targetAccounts = accounts.filter((a) => String(a.id) === wanted || `act_${a.id}` === wanted || String(a.id) === `act_${wanted}`);
    if (targetAccounts.length === 0) targetAccounts = accounts;
  } else {
    const scoredAccounts = accounts.map((a) => {
      let score = 0;
      const accId = String(a.id);
      const accClean = clean(a.name);
      if (Array.isArray(connection.ad_account_ids) && (connection.ad_account_ids.includes(accId) || connection.ad_account_ids.includes(`act_${accId}`))) {
        score += 100;
      }
      if (pageName && accClean) {
        if (pageName === accClean) score += 50;
        else if (pageName.includes(accClean) || accClean.includes(pageName)) score += 30;
      }
      return { account: a, score };
    });

    scoredAccounts.sort((a, b) => b.score - a.score);
    const highConfidence = scoredAccounts.filter((s) => s.score > 0).map((s) => s.account);
    targetAccounts = highConfidence.length > 0 ? highConfidence : accounts;
  }

  const seen = new Map();
  let requiresAdsRead = false;

  // Search candidate accounts (fast exit if high confidence account returns ads)
  for (const account of targetAccounts) {
    try {
      const accountAds = await facebookService.getAdsForAccount(account.id, userToken, pageId);
      for (const ad of accountAds) {
        if (!seen.has(String(ad.id))) {
          seen.set(String(ad.id), {
            ...ad,
            ad_account_id: String(account.id),
            ad_account_name: account.name || String(account.id),
          });
        }
      }
      if (seen.size > 0 && !wanted && targetAccounts.length > 1) {
        break;
      }
    } catch (error) {
      if (facebookService.isAdsReadError(error)) requiresAdsRead = true;
      else console.warn(`[Facebook] ads fetch failed for account ${account.id}: ${String(error.message || error).slice(0, 150)}`);
    }
  }

  // Fallback to remaining accounts if none found yet
  if (seen.size === 0 && !wanted && targetAccounts.length < accounts.length) {
    const remaining = accounts.filter((a) => !targetAccounts.some((t) => String(t.id) === String(a.id))).slice(0, 5);
    await Promise.all(remaining.map(async (account) => {
      try {
        const accountAds = await facebookService.getAdsForAccount(account.id, userToken, pageId);
        for (const ad of accountAds) {
          if (!seen.has(String(ad.id))) {
            seen.set(String(ad.id), {
              ...ad,
              ad_account_id: String(account.id),
              ad_account_name: account.name || String(account.id),
            });
          }
        }
      } catch { /* best effort */ }
    }));
  }

  const ads = Array.from(seen.values());
  const winningAccount = ads[0]?.ad_account_id || wanted || (targetAccounts.length === 1 ? String(targetAccounts[0].id) : null) || null;

  if (ads.length > 0 && winningAccount) {
    const validIds = [...new Set([String(winningAccount), `act_${winningAccount.replace(/^act_/, '')}`])];
    if (JSON.stringify(connection.ad_account_ids) !== JSON.stringify(validIds)) {
      connection.ad_account_ids = validIds;
      await connection.save().catch(() => {});
    }
  }

  // Never overwrite good cached ads with an empty list on transient failure
  const prevCached = fbAdsCache.get(cacheKey);
  if (ads.length === 0 && prevCached?.data?.ads?.length > 0) {
    console.warn(`[Facebook] 0 ads fetched, serving ${prevCached.data.ads.length} previously cached ads`);
    return res.json({ success: true, data: prevCached.data });
  }

  const data = { accounts, ads, ad_account_id: winningAccount, requiresAdsRead };
  if (ads.length > 0 || !wanted) {
    fbAdsCache.set(cacheKey, { data, expiresAt: Date.now() + 15 * 60 * 1000 });
  }

  console.log(`[Facebook] ads for page ${pageId}: ${ads.length} live (account: ${winningAccount || 'none'})${requiresAdsRead ? ' (ads_read missing)' : ''}`);
  res.json({ success: true, data });
});

// --- Per-ad -> employee mappings ---

export const listFacebookMappings = ErrorWrapper(async (req, res) => {
  const filter = { owner: req.user._id };
  if (req.query.page_id) filter.page_id = String(req.query.page_id);
  const mappings = await FacebookAdMapping.find(filter).populate('flow', 'flow_id').sort({ updatedAt: -1 }).lean();
  res.json({ success: true, data: mappings });
});

export const upsertFacebookMapping = ErrorWrapper(async (req, res) => {
  const { connection_id, ad_id = '', campaign_id = '', form_id = '', flow_id } = req.body || {};
  if (!connection_id || !flow_id) throw new ErrorHandler(400, 'connection_id and flow_id are required');
  const connection = await ownedConnection(req.user._id, connection_id);
  await ownedFlow(req.user._id, flow_id);
  const mapping = await FacebookAdMapping.findOneAndUpdate(
    { owner: req.user._id, page_id: connection.page_id, ad_id: String(ad_id), form_id: String(form_id) },
    { owner: req.user._id, page_id: connection.page_id, ad_id: String(ad_id), campaign_id: String(campaign_id), form_id: String(form_id), flow: flow_id, enabled: true },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  res.json({ success: true, data: mapping });
});

export const deleteFacebookMapping = ErrorWrapper(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.mappingId)) throw new ErrorHandler(404, 'Mapping not found');
  const deleted = await FacebookAdMapping.findOneAndDelete({ _id: req.params.mappingId, owner: req.user._id });
  if (!deleted) throw new ErrorHandler(404, 'Mapping not found');
  res.json({ success: true, data: { deleted: true } });
});

// --- Events (unchanged shape, plus ad attribution) ---

const leadStatusFromCall = (event, call) => {
  if (!call) return event.status;
  // ponytail: outcome-level signals win over raw call_status (FE uses call_outcome substring)
  const outcome = String(call.call_outcome || '').toLowerCase();
  if (outcome.includes('qualif')) return 'qualified';
  if (call.callback_scheduled === true || outcome.includes('callback')) return 'callback';
  const callStatus = String(call.call_status || '').toLowerCase();
  if (callStatus === 'completed' && call.answered === true) return 'answered';
  if (['missed', 'no_answer', 'no-answer', 'unanswered'].includes(callStatus)) return 'unreachable';
  if (callStatus === 'failed') return 'failed';
  if (['queued', 'dialing', 'ringing', 'connected', 'in_progress'].includes(callStatus)) return 'dialing';
  return event.status;
};

export const listFacebookLeadEvents = ErrorWrapper(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
  const flows = await Flow.find({ user_id: req.user._id }).select('_id flow_id').lean();
  const flowIds = flows.map((flow) => flow._id);
  const connections = await FacebookLeadConnection.find({ owner: req.user._id }).select('page_id').lean();
  const pageIds = connections.map((connection) => connection.page_id);
  const scope = [{ flow: { $in: flowIds } }];
  if (pageIds.length) scope.push({ flow: null, page_id: { $in: pageIds } });
  const filter = { $or: scope };
  if (req.query.status) filter.status = String(req.query.status);
  if (req.query.phone) filter.phone = { $regex: String(req.query.phone).replace(/[^\d+]/g, ''), $options: 'i' };
  if (req.query.ad_id) filter.ad_id = String(req.query.ad_id);
  if (req.query.startDate || req.query.endDate) {
    filter.createdAt = {};
    if (req.query.startDate) { const start = new Date(req.query.startDate); if (Number.isNaN(start.getTime())) throw new ErrorHandler(400, 'Invalid start date'); filter.createdAt.$gte = start; }
    if (req.query.endDate) { const end = new Date(req.query.endDate); if (Number.isNaN(end.getTime())) throw new ErrorHandler(400, 'Invalid end date'); end.setHours(23, 59, 59, 999); filter.createdAt.$lte = end; }
  }
  const [events, total] = await Promise.all([
    FacebookLeadEvent.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    FacebookLeadEvent.countDocuments(filter),
  ]);
  const callIds = events.map((event) => event.call_id).filter((id) => mongoose.Types.ObjectId.isValid(id));
  const calls = callIds.length ? await CallLog.find({ _id: { $in: callIds } }).select('_id call_status answered call_outcome callback_scheduled').lean() : [];
  const callById = new Map(calls.map((call) => [String(call._id), call]));
  const enrichedEvents = events.map((event) => ({ ...event, status: leadStatusFromCall(event, callById.get(String(event.call_id || ''))) }));
  await Promise.all(enrichedEvents.filter((event, index) => event.status !== events[index].status).map((event) => FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: event.status } })));
  const names = new Map(flows.map((flow) => [String(flow._id), flow.flow_id]));
  res.json({ success: true, data: { events: enrichedEvents.map((event) => ({ ...event, employee: names.get(String(event.flow)) || (event.flow ? 'Employee' : 'Unmapped') })), page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } });
});

export const getFacebookLeadSummary = ErrorWrapper(async (req, res) => {
  const flows = await Flow.find({ user_id: req.user._id }).select('_id').lean();
  const flowIds = flows.map((flow) => flow._id);
  const connections = await FacebookLeadConnection.find({ owner: req.user._id }).select('page_id').lean();
  const pageIds = connections.map((connection) => connection.page_id);
  const scope = [{ flow: { $in: flowIds } }];
  if (pageIds.length) scope.push({ flow: null, page_id: { $in: pageIds } });
  const filter = { $or: scope };
  // ponytail: same date window as list endpoint (was unfiltered, never matched FE)
  if (req.query.startDate || req.query.endDate) {
    filter.createdAt = {};
    if (req.query.startDate) { const start = new Date(req.query.startDate); if (Number.isNaN(start.getTime())) throw new ErrorHandler(400, 'Invalid start date'); filter.createdAt.$gte = start; }
    if (req.query.endDate) { const end = new Date(req.query.endDate); if (Number.isNaN(end.getTime())) throw new ErrorHandler(400, 'Invalid end date'); end.setHours(23, 59, 59, 999); filter.createdAt.$lte = end; }
  }
  const events = await FacebookLeadEvent.find(filter).select('status call_id phone').lean();
  const calls = await CallLog.find({ _id: { $in: events.map((event) => event.call_id).filter((id) => mongoose.Types.ObjectId.isValid(id)) } }).select('_id call_status answered call_outcome callback_scheduled').lean();
  const callById = new Map(calls.map((call) => [String(call._id), call]));
  const summary = events.reduce((out, event) => {
    const status = leadStatusFromCall(event, callById.get(String(event.call_id || '')));
    out[status] = (out[status] || 0) + 1;
    return out;
  }, {});
  summary.total = events.length;
  summary.distinctPhones = new Set(events.map((e) => String(e.phone || '').replace(/\D/g, '')).filter(Boolean)).size;
  res.json({ success: true, data: summary });
});

// Webhook fast-path: persist a stub + enqueue. All fetch/route/dial work
// happens in workers/fbLeadProcessor.js so Meta always gets a <200ms 200.
// jobId = leadgen_id gives natural dedupe on Meta duplicate delivery.
const enqueueLead = async (change, entryPageId) => {
  const leadgenId = String(change.value?.leadgen_id || '').trim();
  const pageId = String(change.value?.page_id || entryPageId || '').trim();
  const formId = String(change.value?.form_id || '').trim();
  if (!leadgenId || !pageId) return;

  const connection = await FacebookLeadConnection.findOne({ page_id: pageId, enabled: true }).select('_id page_id owner').lean();
  if (!connection) return;

  const existing = await FacebookLeadEvent.findOne({ leadgen_id: leadgenId }).select('_id status').lean();
  if (existing) return;

  await FacebookLeadEvent.create({
    leadgen_id: leadgenId, page_id: pageId, form_id: formId, status: 'queued',
  }).catch((error) => {
    if (error?.code === 11000) return null;
    throw error;
  });

  // Paused (workspace toggle or server env): enquiry is saved above, dialing
  // resumes when the workspace toggles back on (queued events re-enqueue).
  if (envCallingOff() || await ownerCallingPaused(connection.owner)) return;

  try {
    await fbLeadQueue.add('dialFbLead', { leadgenId }, { jobId: leadgenId, attempts: 1, removeOnComplete: true });
  } catch (error) {
    // Duplicate job (Meta retry raced us) is fine — the first job owns it.
    if (!/duplicate|already exists/i.test(String(error?.message || ''))) throw error;
  }
};

// Manual redial: exactly one retry budget — allowed only when the event has
// used fewer than 2 dial attempts.
export const retryFacebookLeadEvent = ErrorWrapper(async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.eventId)) throw new ErrorHandler(404, 'Lead event not found');
  const flows = await Flow.find({ user_id: req.user._id }).select('_id').lean();
  const flowIds = flows.map((flow) => flow._id);
  const connections = await FacebookLeadConnection.find({ owner: req.user._id }).select('page_id').lean();
  const pageIds = connections.map((connection) => connection.page_id);
  const event = await FacebookLeadEvent.findOne({
    _id: req.params.eventId,
    $or: [{ flow: { $in: flowIds } }, { flow: null, page_id: { $in: pageIds } }],
  });
  if (!event) throw new ErrorHandler(404, 'Lead event not found');
  if (!['failed', 'queued'].includes(event.status)) throw new ErrorHandler(400, `Only failed/queued leads can be retried (status: ${event.status})`);
  if ((event.attempt_count || 0) >= 2) throw new ErrorHandler(400, 'Retry budget exhausted (max 1 retry)');
  event.status = 'queued';
  event.error = '';
  event.next_attempt_at = null;
  await event.save();
  await fbLeadQueue.add('dialFbLead', { leadgenId: event.leadgen_id }, { jobId: `manual-${event.leadgen_id}-${Date.now()}`, attempts: 1, removeOnComplete: true });
  res.json({ success: true, data: { queued: true } });
});

export const getFbLeadMetrics = ErrorWrapper(async (req, res) => {
  // (The worker's in-memory counters are process-global and deliberately
  // excluded from this per-tenant response.)
  const pageIds = await FacebookLeadConnection.distinct('page_id', { owner: req.user._id });
  const pageFilter = pageIds.length ? { page_id: { $in: pageIds } } : { page_id: '__none__' };
  const [queued, dialing, failed] = await Promise.all([
    FacebookLeadEvent.countDocuments({ ...pageFilter, status: 'queued' }),
    FacebookLeadEvent.countDocuments({ ...pageFilter, status: 'dialing' }),
    FacebookLeadEvent.countDocuments({ ...pageFilter, status: 'failed' }),
  ]);
  res.json({ success: true, data: { queued, dialing, failed } });
});

// --- Master AI-calling switch (Enquiries page toggle) ---
// OFF = new enquiries are still saved, but never dialed until resumed.

const envCallingOff = () =>
  String(process.env.FB_INSTANT_CALL_ENABLED || 'true').toLowerCase() === 'false';

const ownerCallingPaused = async (ownerId) => {
  if (!ownerId) return false;
  const user = await User.findById(ownerId).select('fbCallingPaused').lean();
  return user?.fbCallingPaused === true;
};

export const getCallingStatus = ErrorWrapper(async (req, res) => {
  const me = await User.findById(req.user._id).select('fbCallingPaused').lean();
  const paused = envCallingOff() || me?.fbCallingPaused === true;
  res.json({ success: true, data: { paused, managed_by_env: envCallingOff() } });
});

export const setCallingPaused = ErrorWrapper(async (req, res) => {
  const paused = (req.body || {}).paused === true;
  if (envCallingOff() && !paused) {
    throw new ErrorHandler(409, 'Auto-calling is disabled on the server (FB_INSTANT_CALL_ENABLED=false). Ask your admin to enable it first.');
  }
  await User.updateOne({ _id: req.user._id }, { $set: { fbCallingPaused: paused } });
  let resumed = 0;
  if (!paused) {
    // Resume: re-queue everything waiting for this workspace.
    const pageIds = await FacebookLeadConnection.distinct('page_id', { owner: req.user._id });
    if (pageIds.length) {
      const waiting = await FacebookLeadEvent.find({ page_id: { $in: pageIds }, status: 'queued' })
        .select('leadgen_id').sort({ createdAt: 1 }).limit(500).lean();
      for (const event of waiting) {
        try {
          await fbLeadQueue.add('dialFbLead', { leadgenId: event.leadgen_id }, { jobId: event.leadgen_id, attempts: 1, removeOnComplete: true });
          resumed += 1;
        } catch {
          // Duplicate job (already queued) is fine.
        }
      }
    }
  }
  res.json({ success: true, data: { paused, resumed } });
});

export const verifyFacebookLeadWebhook = (req, res) => {
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === process.env.FB_LEAD_VERIFY_TOKEN) return res.status(200).send(req.query['hub.challenge']);
  return res.sendStatus(403);
};

export const receiveFacebookLeadWebhook = async (req, res) => {
  const signature = String(req.headers['x-hub-signature-256'] || '');
  const secret = process.env.FB_APP_SECRET || process.env.META_APP_SECRET;
  if (!secret) return res.sendStatus(503);
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.from(JSON.stringify(req.body))).digest('hex')}`;
  const received = Buffer.from(signature);
  const calculated = Buffer.from(expected);
  if (received.length !== calculated.length || !crypto.timingSafeEqual(received, calculated)) return res.sendStatus(403);
  res.status(200).send('EVENT_RECEIVED');
  if (req.body?.object !== 'page') return;
  for (const entry of req.body.entry || []) for (const change of entry.changes || []) {
    if (change.field !== 'leadgen') continue;
    enqueueLead(change, entry.id).catch((error) => console.error('[Facebook Lead Ads] Lead enqueue failed:', error.message));
  }
};
