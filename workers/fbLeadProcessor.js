import axios from 'axios';
import mongoose from 'mongoose';
import cluster from 'cluster';
import dotenv from 'dotenv';
import { fbLeadQueue } from '../config/queue.js';
import { dnsReadyPromise } from '../config/dnsResolver.js';
import { agentServiceUrl } from '../config/agentService.js';
import { windowCheck } from '../utils/dialGates.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { budgetForCall } from '../controllers/billingController.js';
import FacebookLeadConnection from '../models/FacebookLeadConnection.js';
import FacebookAdMapping from '../models/FacebookAdMapping.js';
import FacebookLeadEvent from '../models/FacebookLeadEvent.js';
import CallLog from '../models/CallLogs.js';
import Flow from '../models/Flow.js';
import User from '../models/User.js';
import SipTrunk from '../models/SipTrunk.js';
import DncEntry from '../models/DncEntry.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import * as facebookService from '../services/facebookService.js';
import { fireMetaLeadReply } from '../services/whatsappAutoReplyService.js';

dotenv.config();

// In-memory counters for /metrics scrapers or logs. Middleware-free so the
// webhook path stays dependency-light.
export const fbLeadMetrics = {
  received: 0,
  dialed: 0,
  failed: 0,
  latencyMsTotal: 0,
  latencyMsCount: 0,
};

export const FB_CALL_WINDOW = {
  callingWindow: { start: '06:00', end: '22:00' },
  callingDays: [0, 1, 2, 3, 4, 5, 6],
  timezone: 'Asia/Kolkata',
};
const MAX_DIAL_ATTEMPTS = 2; // initial + exactly 1 redial
const retryDelayMs = () => Number(process.env.FB_LEAD_RETRY_DELAY_MS || 5 * 60_000);

const connectMongoDB = async () => {
  if (mongoose.connection.readyState !== 1) {
    await dnsReadyPromise;
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent');
  }
};

const phoneFromLead = (lead) => {
  const fields = Array.isArray(lead.field_data) ? lead.field_data : [];
  const value = fields.find((f) => /phone|mobile|whatsapp/i.test(String(f.name)))?.values?.[0];
  return normalizePhoneNumber(String(value || ''));
};

const dynamicDataFromLead = (lead) => Object.fromEntries(
  (Array.isArray(lead.field_data) ? lead.field_data : []).flatMap((field) => {
    const key = String(field.name || '').replace(/[^a-zA-Z0-9_]/g, '_').toLowerCase();
    const value = Array.isArray(field.values) ? field.values[0] : field.values;
    return key && value != null && String(value).trim() ? [[key, String(value)]] : [];
  }).slice(0, 100)
);

const resolveFlow = async (connection, lead) => {
  const adId = String(lead.ad_id || '');
  const campaignId = String(lead.campaign_id || '');
  const formId = String(lead.form_id || '');
  const base = { owner: connection.owner, page_id: connection.page_id, enabled: true };
  if (adId) {
    const exact = await FacebookAdMapping.findOne({ ...base, ad_id: adId }).select('flow').lean();
    if (exact?.flow) return { flowId: exact.flow, unmapped: false };
  }
  for (const fallback of [
    campaignId ? { campaign_id: campaignId, ad_id: '' } : null,
    formId ? { form_id: String(formId), ad_id: '' } : null,
  ].filter(Boolean)) {
    const match = await FacebookAdMapping.findOne({ ...base, ...fallback }).select('flow').lean();
    if (match?.flow) return { flowId: match.flow, unmapped: false };
  }
  if (connection.default_flow) return { flowId: connection.default_flow, unmapped: true };
  return { flowId: null, unmapped: true };
};

const isRetryableDialError = (error) => {
  const status = error?.response?.status;
  if (error?.code === 'ECONNABORTED' || error?.code === 'ETIMEDOUT' || error?.code === 'ECONNREFUSED') return true;
  if (Number.isInteger(status) && status >= 500) return true;
  return false;
};

const scheduleRetry = async (event, delayMs, errorMessage) => {
  const next = new Date(Date.now() + delayMs);
  await FacebookLeadEvent.updateOne(
    { _id: event._id },
    { $set: { status: 'queued', next_attempt_at: next, error: String(errorMessage || '').slice(0, 500) } }
  );
  await fbLeadQueue.add(
    'dialFbLead',
    { leadgenId: event.leadgen_id },
    { jobId: `retry-${event.leadgen_id}-${event.attempt_count}`, delay: delayMs, attempts: 1, removeOnComplete: true }
  );
  return next;
};

export const processFbLeadJob = async (job) => {
  await connectMongoDB();
  const leadgenId = String(job.data?.leadgenId || '').trim();
  if (!leadgenId) throw new Error('Missing leadgenId in job data');
  const startedAt = Date.now();

  // Atomic claim: only one worker dials this lead even on Meta duplicate
  // delivery or multi-instance processing.
  const event = await FacebookLeadEvent.findOneAndUpdate(
    { leadgen_id: leadgenId, status: 'queued' },
    { $set: { status: 'dialing', next_attempt_at: null } },
    { new: true }
  );
  if (!event) return { success: true, message: 'Lead already handled, skipping duplicate.' };

  const failTerminal = async (message) => {
    fbLeadMetrics.failed += 1;
    await FacebookLeadEvent.updateOne(
      { _id: event._id },
      { $set: { status: 'failed', error: String(message || '').slice(0, 500), next_attempt_at: null } }
    );
    throw new Error(message);
  };

  const connection = await FacebookLeadConnection.findOne({ page_id: event.page_id, enabled: true }).sort({ updatedAt: -1 });
  if (!connection) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'skipped', error: 'Page disconnected', next_attempt_at: null } });
    return { success: true, message: 'Page disconnected, lead skipped.' };
  }

  // Master switch flipped while this job waited: park it back in queue.
  // Resume re-enqueues all queued events, so nothing is lost.
  if (String(process.env.FB_INSTANT_CALL_ENABLED || 'true').toLowerCase() === 'false'
    || (await User.findById(connection.owner).select('fbCallingPaused').lean())?.fbCallingPaused === true) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'queued', error: 'AI calling paused', next_attempt_at: null } });
    return { success: true, message: 'AI calling paused, lead parked.' };
  }

  let lead;
  try {
    const userToken = connection.user_access_token ? decryptSecret(connection.user_access_token) : '';
    lead = await facebookService.getLeadDetails(leadgenId, decryptSecret(connection.access_token), userToken || undefined);
  } catch (error) {
    if (/190|expired|revoked|permissions/i.test(String(error?.message || ''))) {
      await FacebookLeadConnection.updateOne({ _id: connection._id }, { $set: { enabled: false } });
    }
    return failTerminal(`Lead fetch failed: ${error?.message}`);
  }

  // Fill attribution fetched from Graph (webhook only carries ids).
  event.ad_id = String(lead.ad_id || event.ad_id || '');
  event.ad_name = String(lead.ad_name || '');
  event.campaign_id = String(lead.campaign_id || '');
  event.campaign_name = String(lead.campaign_name || '');
  event.payload = lead;

  const { flowId, unmapped } = await resolveFlow(connection, { ...lead, form_id: lead.form_id || event.form_id });
  if (!flowId) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'skipped', error: 'No employee mapped for this ad', next_attempt_at: null, payload: lead } });
    return { success: true, message: 'No employee mapped, lead skipped.' };
  }

  const phone = event.phone || phoneFromLead(lead);
  if (!phone) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { flow: flowId, status: 'skipped', error: 'No phone field in lead', next_attempt_at: null, payload: lead, unmapped } });
    return { success: true, message: 'No phone in lead, skipped.' };
  }

  // WhatsApp auto-reply: mapped per-ad template, independent of the call
  // flow. Fire and forget so dialing is never delayed by Graph.
  fireMetaLeadReply({
    workspaceId: connection.owner,
    phone,
    adId: event.ad_id,
    leadgenId,
    connectionId: String(connection._id),
  }).catch((error) => console.error('[WhatsApp] Meta lead auto-reply failed:', error.message));

  const flow = await Flow.findById(flowId).lean();
  if (!flow) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'skipped', error: 'Employee not found', next_attempt_at: null, payload: lead, phone } });
    return { success: true, message: 'Employee not found, skipped.' };
  }
  if (flow.paused) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { flow: flowId, status: 'skipped', error: 'Employee is paused', next_attempt_at: null, payload: lead, phone, unmapped } });
    return { success: true, message: 'Employee paused, skipped.' };
  }
  if (await DncEntry.exists({ owner: flow.user_id, phone })) {
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { flow: flowId, status: 'skipped', error: 'Number is on the Do-Not-Call list', next_attempt_at: null, payload: lead, phone, unmapped } });
    return { success: true, message: 'DNC hit, skipped.' };
  }

  // Compliance: same 06:00-22:00 IST window as manual/internal paths.
  // Out-of-window does NOT consume the single retry; it reschedules to open.
  const check = await windowCheck(FB_CALL_WINDOW);
  if (!check.open) {
    const delay = check.opensAt ? Math.max(0, check.opensAt.getTime() - Date.now()) : 60 * 60000;
    const next = new Date(Date.now() + delay);
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { flow: flowId, status: 'queued', error: check.reason || 'Outside permitted calling window', next_attempt_at: next, payload: lead, phone, unmapped } });
    await fbLeadQueue.add('dialFbLead', { leadgenId }, { jobId: `window-${leadgenId}-${next.getTime()}`, delay, attempts: 1, removeOnComplete: true });
    return { success: true, rescheduled: true, message: check.reason || 'Outside calling window.' };
  }

  let cappedMinutes;
  let callerId = flow.phone_number || undefined;
  try {
    const budget = await budgetForCall(flow.user_id, flow);
    cappedMinutes = budget.cappedMinutes;
  } catch (error) {
    // 402 insufficient credits is terminal (owner tops up, then uses Retry).
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { flow: flowId, status: 'failed', error: String(error?.message || 'Insufficient credits').slice(0, 500), next_attempt_at: null, payload: lead, phone, unmapped } });
    fbLeadMetrics.failed += 1;
    throw error;
  }

  const user = await User.findById(flow.user_id).select('email').lean();
  const sipTrunkId = user?.email ? await SipTrunk.getSipTrunkIdByEmail(user.email) : null;

  try {
    const dynamicData = {
      ...dynamicDataFromLead(lead),
      telecrm_lead_id: String(event._id),
      source: 'facebook',
      lead_received_at: lead.created_time || new Date().toISOString(),
      // Keep context lean for lightweight models — only human-readable fields.
      fb_ad_name: String(lead.ad_name || ''),
      fb_adset_name: String(lead.adset_name || ''),
      fb_campaign_name: String(lead.campaign_name || ''),
      fb_platform: String(lead.platform || ''),
    };
    const response = await axios.post(`${agentServiceUrl()}/telephony/start-call/${flow._id}`, { dynamic_data: dynamicData }, {
      params: {
        phone_number: phone,
        ...(sipTrunkId ? { sip_trunk_id: sipTrunkId } : {}),
        ...(callerId ? { caller_id: callerId } : {}),
        ...(cappedMinutes ? { max_duration_minutes: cappedMinutes } : {}),
      },
      timeout: 30000,
      validateStatus: () => true,
    });
    if (response.status < 200 || response.status >= 300) {
      const err = new Error(response.data?.detail || response.data?.message || 'Voice service rejected the call');
      err.response = response;
      throw err;
    }
    const latencyMs = Date.now() - startedAt;
    fbLeadMetrics.dialed += 1;
    fbLeadMetrics.latencyMsTotal += latencyMs;
    fbLeadMetrics.latencyMsCount += 1;
    const dialedCallId = String(response.data?.call_log_id || response.data?.data?.call_log_id || '');
    await FacebookLeadEvent.updateOne(
      { _id: event._id },
      {
        $set: {
          flow: flowId, status: 'called', payload: lead, phone, unmapped,
          call_id: dialedCallId,
          error: '', next_attempt_at: null,
        },
        $inc: { attempt_count: 1 },
      }
    );
    // Denormalize ad attribution onto the call log so campaign/ad call
    // views can show origin without joining FacebookLeadEvent.
    if (mongoose.Types.ObjectId.isValid(dialedCallId)) {
      await CallLog.updateOne(
        { _id: dialedCallId },
        {
          $set: {
            source: 'facebook',
            telecrm_lead_id: String(event._id),
            ad_id: String(lead.ad_id || ''),
            ad_name: String(lead.ad_name || ''),
            fb_campaign_id: String(lead.campaign_id || ''),
            fb_campaign_name: String(lead.campaign_name || ''),
          },
        }
      ).catch((error) => console.warn(`[FBLead] ad backfill skipped for ${dialedCallId}: ${error.message}`));
    }
    console.log(`[FBLead] dialed leadgen=${leadgenId} phone=${phone} latency_ms=${latencyMs}`);
    return { success: true, message: 'Call initiated.' };
  } catch (error) {
    const attempts = (event.attempt_count || 0) + 1;
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { flow: flowId, payload: lead, phone, unmapped }, $inc: { attempt_count: 1 } });
    const message = error?.response?.data?.detail || error?.response?.data?.message || error?.message || 'Voice service rejected the call';
    // Exactly one redial for transient voice-service failures.
    if (attempts < MAX_DIAL_ATTEMPTS && isRetryableDialError(error)) {
      const next = await scheduleRetry({ ...event.toObject(), attempt_count: attempts }, retryDelayMs(), message);
      console.warn(`[FBLead] dial failed (attempt ${attempts}), retry at ${next.toISOString()}: ${message}`);
      return { success: true, rescheduled: true, message: `Dial failed, retry scheduled: ${message}` };
    }
    fbLeadMetrics.failed += 1;
    await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'failed', error: String(message).slice(0, 500), next_attempt_at: null } });
    throw error;
  }
};

// Reconciler for stuck jobs (worker crash between claim and dial).
export const reconcileStuckFbLeads = async () => {
  try {
    await connectMongoDB();
    const cutoff = new Date(Date.now() - 10 * 60000);
    const stuck = await FacebookLeadEvent.find({
      status: { $in: ['queued', 'dialing'] },
      $or: [{ next_attempt_at: null }, { next_attempt_at: { $lte: new Date() } }],
      updatedAt: { $lte: cutoff },
    }).select('_id leadgen_id status attempt_count').limit(50).lean();
    for (const event of stuck) {
      if ((event.attempt_count || 0) >= MAX_DIAL_ATTEMPTS) {
        await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'failed', error: 'Abandoned: retry budget exhausted', next_attempt_at: null } });
        continue;
      }
      await FacebookLeadEvent.updateOne({ _id: event._id }, { $set: { status: 'queued', next_attempt_at: null } });
      await fbLeadQueue.add('dialFbLead', { leadgenId: event.leadgen_id }, { jobId: `reconcile-${event.leadgen_id}-${Date.now()}`, attempts: 1, removeOnComplete: true });
    }
    if (stuck.length) console.log(`[FBLead] reconciled ${stuck.length} stuck leads`);
    return stuck.length;
  } catch (error) {
    console.error('[FBLead] reconciler failed:', error.message);
    return 0;
  }
};

let processorInitialized = false;

export const initializeFbLeadProcessor = async () => {
  if (processorInitialized) return;
  await connectMongoDB();
  const concurrency = Number(process.env.FB_LEAD_QUEUE_CONCURRENCY || 10);
  fbLeadQueue.process('dialFbLead', concurrency, (job) => processFbLeadJob(job));
  processorInitialized = true;
};

const isWorker = cluster.isWorker || !cluster.isPrimary;
if (isWorker) {
  initializeFbLeadProcessor().catch((error) => console.error('[FBLead] Failed to initialize:', error.message));
}

export { fbLeadQueue };
