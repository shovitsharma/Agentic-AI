import axios from "axios";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import Flow from "../models/Flow.js";
import SipTrunk from "../models/SipTrunk.js";
import DncEntry from "../models/DncEntry.js";
import { normalizePhoneNumber } from "../utils/phone.js";
import { windowCheck } from "../utils/dialGates.js";
import { agentServiceUrl } from '../config/agentService.js';
import { budgetForCall } from "./billingController.js";

export const launchCall = async ({ user, agent_id, phone_number, call_transfer_number, source, dynamicData = {} }) => {

    let flow = null;
    if (!agent_id) {
        flow = await Flow.findOne({ user_id: user._id, production: false });
        if (!flow) throw new ErrorHandler(400, 'No agent found');
        agent_id = flow._id;
    } else {
        flow = await Flow.findOne({ _id: agent_id, user_id: user._id }).select('global_settings outbound_mode static_flow').lean();
    }
    if (!flow) throw new ErrorHandler(404, 'Agent not found');

    const sipId = await SipTrunk.getSipTrunkIdByEmail(user.email);
    const normalized = normalizePhoneNumber(phone_number);

    if (!normalized) {
        throw new ErrorHandler(400, 'Invalid phone number');
    }

    // Same compliance gates as the internal ai-call path: DNC suppression
    // plus default calling window (test calls must not bypass compliance).
    const blocked = await DncEntry.findOne({ owner: user._id, phone: normalized }).select('_id').lean();
    if (blocked) {
        throw new ErrorHandler(403, 'Number is on the Do-Not-Call list');
    }

    const check = await windowCheck({
        callingWindow: { start: "06:00", end: "22:00" },
        callingDays: [0, 1, 2, 3, 4, 5, 6],
        timezone: "Asia/Kolkata",
    });
    if (!check.open) {
        throw new ErrorHandler(403, check.reason || 'Outside permitted calling window');
    }

    // Spend gate: 402 when the balance cannot cover a single 30s block,
    // otherwise the call is capped at what the balance affords.
    const budget = await budgetForCall(user._id, flow);

    const svcUrl = agentServiceUrl();

    // Origin label stored on the call_log by agent-python (default "instant"
    // when omitted). Manual UI dials pass source:"manual", test dials "test".
    const origin = String(source || 'instant').trim().slice(0, 40) || 'instant';

    const resp = await axios.post(
        `${svcUrl}/telephony/start-call/${agent_id}`,
        { dynamic_data: { ...dynamicData, source: origin } },
        {
            params: {
                sip_trunk_id: sipId,
                phone_number,
                call_transfer_number,
                max_duration_minutes: budget.cappedMinutes
            },
            headers: { 'Content-Type': 'application/json' },
            validateStatus: false
        }
    );

    if (resp.status !== 200 && resp.status !== 201) {
        throw new ErrorHandler(resp.status, resp.data?.message || resp.data?.detail || 'Call failed');
    }

    return resp.data;
};

const createCall = ErrorWrapper(async (req, res) => {
    const data = await launchCall({ ...req.body, user: req.user });
    res.json({ success: true, message: 'Call initiated', data });
});

export { createCall };
