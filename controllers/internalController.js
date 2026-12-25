import axios from "axios";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import crypto from "crypto";
import Campaign from "../models/Campaign.js";
import SipTrunk from "../models/SipTrunk.js";
import User from "../models/User.js";
import Flow from "../models/Flow.js";
import DncEntry from "../models/DncEntry.js";
import { normalizePhoneNumber } from "../utils/phone.js";
import { windowCheck } from "../utils/dialGates.js";
import { streamRecording } from "./recordingController.js";
import { generateRecordingPath } from "../utils/recordingUtils.js";
import { agentServiceUrl } from '../config/agentService.js';
import mongoose from 'mongoose';
import { assertSufficientCredits, budgetForCall } from './billingController.js';

const phoneRegex = /(\d{10})\D*$/;

// Best-effort owner + bound-Caller-ID resolution for a flow. Never throws:
// enforcement treats unknown as unresolvable, never as blocked.
const mongooseFlowLookup = async (agent_id, owner_email) => {
  try {
    const flow = await Flow.findById(agent_id).select('user_id phone_number paused global_settings outbound_mode static_flow').lean();
    let ownerId = flow?.user_id;
    if (!ownerId && owner_email) {
      const user = await User.findOne({ email: String(owner_email).toLowerCase().trim() }).select('_id').lean();
      ownerId = user?._id;
    }
    return { ownerId, callerId: flow?.phone_number || undefined, paused: flow?.paused === true, flow };
  } catch {
    return {};
  }
};

// Service-to-service call trigger: everything is explicit — no req.user.
const createInternalCall = ErrorWrapper(async (req, res) => {
    const {
        agent_id,
        phone_number,
        sip_trunk_id,
        owner_email,
        campaign_id,
        call_transfer_number,
        dynamic_data
    } = req.body;

    if (!agent_id) throw new ErrorHandler(400, 'agent_id is required');
    if (!owner_email) throw new ErrorHandler(400, 'owner_email is required');
    if (!phone_number || !phoneRegex.test(phone_number)) {
        throw new ErrorHandler(400, 'Invalid phone number');
    }

    let sipId = sip_trunk_id;
    if (!sipId || !(await SipTrunk.isPlivoTrunk(sipId))) {
        // Older jobs may carry a TeleCMI/Twilio trunk id. Never dial it;
        // resolve the current workspace Plivo trunk instead.
        if (!owner_email) throw new ErrorHandler(400, 'sip_trunk_id or owner_email is required');
        sipId = await SipTrunk.getSipTrunkIdByEmail(owner_email);
    }

    // Resolve owner + bound Caller ID for this flow.
    let ownerId;
    let caller_id;
    let cappedMinutes;
    let budgetFailed = false;
    try {
      const flow = await mongooseFlowLookup(agent_id, owner_email);
      ownerId = flow?.ownerId;
      caller_id = flow?.callerId;
      const ownerUser = await User.findOne({ email: String(owner_email).toLowerCase().trim() }).select('_id').lean();
      if (!ownerUser || !ownerId || String(ownerUser._id) !== String(ownerId)) throw new ErrorHandler(403, 'Agent does not belong to the requested owner');
      if (flow?.paused) throw new ErrorHandler(403, 'Agent is paused');
      // Spend gate + balance cap (402 when not even a 30s block is affordable).
      if (ownerId) cappedMinutes = (await budgetForCall(ownerId, flow?.flow)).cappedMinutes;
    } catch (e) {
      if (e instanceof ErrorHandler) throw e;
      budgetFailed = true;
      console.error('[ai-call] Flow lookup failed:', e.message);
    }

    // Instant-path compliance: DNC suppression + calling window.
    const normalized = normalizePhoneNumber(phone_number);
    if (ownerId && !cappedMinutes) {
      // Fail closed: never dial uncapped because billing was unreachable.
      if (budgetFailed) throw new ErrorHandler(503, 'Billing temporarily unavailable. Retry the call.');
      await assertSufficientCredits(ownerId);
    }
    if (ownerId && normalized) {
      const blocked = await DncEntry.findOne({ owner: ownerId, phone: normalized }).select('_id').lean();
      if (blocked) throw new ErrorHandler(403, 'Number is on the Do-Not-Call list');
    }

    let windowCfg = { callingWindow: { start: "06:00", end: "22:00" }, callingDays: [0, 1, 2, 3, 4, 5, 6], timezone: "Asia/Kolkata" };
    if (campaign_id) {
      try {
        const campaign = await Campaign.findOne({ _id: campaign_id, owner: ownerId }).select('callingWindow callingDays timezone').lean();
        if (campaign?.callingWindow?.start && campaign?.callingWindow?.end) {
          windowCfg = {
            callingWindow: campaign.callingWindow,
            callingDays: campaign.callingDays?.length ? campaign.callingDays : [0, 1, 2, 3, 4, 5, 6],
            timezone: campaign.timezone || "Asia/Kolkata",
          };
        }
      } catch (e) {
        console.error('[ai-call] Campaign window lookup failed, using default:', e.message);
      }
    }
    const check = await windowCheck(windowCfg);
    if (!check.open) {
      throw new ErrorHandler(403, check.reason || 'Outside permitted calling window');
    }

    const svcUrl = agentServiceUrl();

    const resp = await axios.post(
        `${svcUrl}/telephony/start-call/${agent_id}`,
        { dynamic_data: dynamic_data || {} },
        {
            params: {
                sip_trunk_id: sipId,
                phone_number,
                call_transfer_number,
                campaign_id,
                ...(caller_id ? { caller_id } : {}),
                ...(cappedMinutes ? { max_duration_minutes: cappedMinutes } : {})
            },
            headers: { 'Content-Type': 'application/json' },
            validateStatus: false
        }
    );

    if (resp.status !== 200 && resp.status !== 201) {
        throw new ErrorHandler(resp.status, resp.data?.message || resp.data?.detail || 'Call failed');
    }

    res.json({ success: true, message: 'Call initiated', data: resp.data });
});

// CRM auto-provisioning is retired: Tezcall accounts are managed separately
// (Clients page). Kept as 410 so callers fail loudly instead of silently
// recreating shadow users.
const provisionUser = ErrorWrapper(async () => {
    throw new ErrorHandler(410, 'Auto-provisioning is disabled. Create client accounts from the admin Clients page.');
});

const getCampaignAgent = ErrorWrapper(async (req, res) => {
    const owner = await resolveInternalOwner(req);
    const campaign = await Campaign.findOne({ _id: req.params.id, owner }).lean();
    if (!campaign) throw new ErrorHandler(404, 'Campaign not found');

    const agent = campaign.agents?.[0];
    if (!agent) throw new ErrorHandler(404, 'Campaign has no agent linked');

    res.json({
        success: true,
        data: {
            campaign_id: campaign._id,
            campaignName: campaign.campaignName,
            agent_id: agent.id,
            agent_name: agent.name,
            call_transfer_number: campaign.call_transfer_number
        }
    });
});

const listCampaigns = ErrorWrapper(async (req, res) => {
    const owner = await resolveInternalOwner(req);
    const filter = { owner };
    const campaigns = await Campaign.find(filter)
        .select('campaignName agents owner call_transfer_number retry appointment_booking meeting_confirmation createdAt')
        .sort({ createdAt: -1 })
        .lean();
    res.json({ success: true, data: campaigns });
});

const updateCampaignConfig = ErrorWrapper(async (req, res) => {
    const owner = await resolveInternalOwner(req);
    const allowed = ['retry', 'appointment_booking', 'meeting_confirmation', 'callback_scheduling', 'call_transfer_number'];
    const update = {};
    for (const key of allowed) {
        if (req.body[key] !== undefined) update[key] = req.body[key];
    }
    if (Object.keys(update).length === 0) {
        throw new ErrorHandler(400, `No updatable fields provided (allowed: ${allowed.join(', ')})`);
    }

    const campaign = await Campaign.findOneAndUpdate(
        { _id: req.params.id, owner },
        { $set: update },
        { new: true, runValidators: true }
    ).lean();
    if (!campaign) throw new ErrorHandler(404, 'Campaign not found');

    res.json({ success: true, data: campaign });
});

const resolveInternalOwner = async (req) => {
    const owner = String(req.query.owner || '').trim();
    const ownerEmail = String(req.query.owner_email || '').trim().toLowerCase();
    if (owner) {
        if (!mongoose.isValidObjectId(owner)) throw new ErrorHandler(400, 'owner must be a valid user id');
        return owner;
    }
    if (ownerEmail) {
        const user = await User.findOne({ email: ownerEmail }).select('_id').lean();
        if (!user) throw new ErrorHandler(404, 'Owner not found for owner_email');
        return user._id;
    }
    throw new ErrorHandler(400, 'owner is required');
};

const getSipTrunkByEmail = ErrorWrapper(async (req, res) => {
    const { email } = req.query;
    if (!email) throw new ErrorHandler(400, 'email query param is required');
    const sipTrunkId = await SipTrunk.getSipTrunkIdByEmail(email);
    res.json({ success: true, data: { sip_trunk_id: sipTrunkId } });
});

// DNC check for server-driven instant dials (crm_server auto-call path).
// Owner resolves exactly like ai-call trunk lookup: explicit owner user-id,
// else owner_email. Returns { blocked } — never throws for unknown numbers.
const checkDnc = ErrorWrapper(async (req, res) => {
    const { owner, owner_email, phone } = req.query;
    if (!phone) throw new ErrorHandler(400, 'phone query param is required');

    let ownerId = owner;
    if (!ownerId) {
        if (!owner_email) throw new ErrorHandler(400, 'owner or owner_email query param is required');
        const user = await User.findOne({ email: String(owner_email).toLowerCase().trim() }).select('_id');
        if (!user) throw new ErrorHandler(404, 'Owner not found for owner_email.');
        ownerId = user._id;
    }

    const normalized = normalizePhoneNumber(phone);
    if (!normalized) throw new ErrorHandler(400, 'Invalid phone number.');

    const hit = await DncEntry.findOne({ owner: ownerId, phone: normalized }).select('_id').lean();
    res.json({ success: true, data: { blocked: !!hit, phone: normalized } });
});

// Trusted stream: crm_server proxies recordings for its own authenticated users,
// so no per-user access check here — the service token is the gate.
const getInternalRecording = ErrorWrapper(async (req, res) => {
    const { campaign_name, agent_id, called_from, filename } = req.params;
    const { date } = req.query;

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("outbound", recordingDate, campaign_name, agent_id, called_from, filename);

    try {
        await streamRecording(req, res, recordingPath, filename);
    } catch (fileError) {
        throw new ErrorHandler(404, 'Recording not found');
    }
});

export {
    createInternalCall,
    provisionUser,
    getCampaignAgent,
    listCampaigns,
    updateCampaignConfig,
    getSipTrunkByEmail,
    checkDnc,
    getInternalRecording
};
