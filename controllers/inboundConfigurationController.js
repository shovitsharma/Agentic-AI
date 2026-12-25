import axios from "axios";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import Flow from "../models/Flow.js";
import Campaign from "../models/Campaign.js";
import SipTrunk from "../models/SipTrunk.js";
import { agentServiceUrl } from '../config/agentService.js';
import { assertSufficientCredits } from "./billingController.js";

export const createInboundTrunk = async (req, res) => {
  const { name, numbers, username, password } = req.body;

  if (!name || !numbers || !Array.isArray(numbers)) {
    throw new ErrorHandler(400, 'Name and numbers required');
  }

  const url = `${agentServiceUrl()}/sip/inbound-trunk/create`;

  try {
    const resp = await axios.post(url, { name, numbers, krisp_enabled: true, username, password }, {
      headers: { accept: 'application/json' }
    });

    // Record trunk ownership node-side: LiveKit trunks are global, so the
    // dispatch-rule check below uses this registry to pin trunkIds to owners.
    const trunkId = resp.data?.data?.sid || resp.data?.data?.trunk_id || resp.data?.data?.id;
    if (trunkId) {
      await SipTrunk.findOneAndUpdate(
        { sip_trunk_id: String(trunkId) },
        { $set: { sip_trunk_id: String(trunkId), owner: req.user._id, provider: 'inbound', name, numbers } },
        { upsert: true }
      );
    }

    res.json({ success: true, data: resp.data.data, message: 'Inbound trunk created' });
  } catch (error) {
    throw new ErrorHandler(400, 'Failed to create inbound trunk');
  }
};

export const createDispatchRule = async (req, res) => {
  const { user } = req;
  const {
    name,
    trunkId,
    agentName,
    assistantId,
    campaignId
  } = req.body;

  if (!name || !trunkId || !agentName || !assistantId || !campaignId) {
    throw new ErrorHandler(400, "Name, trunk_id, agent_name, assistant_id and campaign_id are required");
  }

  let assistant;
  let campaign;
  let questions;
  
  try {
    assistant = await Flow.findOne({ _id: assistantId, user_id: user._id });
    campaign = await Campaign.findOne({ _id: campaignId, owner: user._id });
    questions = campaign?.questions || [];
    
    if (!assistant) {
      throw new ErrorHandler(400, "Assistant not found");
    }

    if (assistant.paused) {
      throw new ErrorHandler(400, "Assistant is paused");
    }
    
    if (!campaign) {
      throw new ErrorHandler(400, "Campaign not found");
    }

  } catch (error) {
    if (error instanceof ErrorHandler) {
      throw error;
    }
    throw new ErrorHandler(500, `Database error: ${error.message}`);
  }

  // Trunk ownership: the trunk must be one the workspace created (recorded
  // node-side at creation) or one of its provider trunks. Workspaces that
  // never created a trunk through node keep the legacy open path, flagged.
  const ownedTrunk = await SipTrunk.exists({
    sip_trunk_id: String(trunkId),
    $or: [{ owner: user._id }, { owner: String(user._id) }],
  });
  if (!ownedTrunk) {
    const hasOwnTrunks = await SipTrunk.exists({ $or: [{ owner: user._id }, { owner: String(user._id) }] });
    if (hasOwnTrunks) {
      throw new ErrorHandler(403, "Trunk not found in this workspace");
    }
    console.warn(`[Inbound] Legacy dispatch rule by ${user._id} on untracked trunk ${trunkId}.`);
  }


  const payload = {
    name,
    trunk_id: trunkId,
    room_prefix: "room-",
    rule_type: "individual",
    agent_name: agentName,
    metadata: {
      call_type: "inbound",
      agent_id: assistantId,
      owner: user._id,
      questions,
      campaign_name: campaign?.campaignName || "",
      campaign_id: campaignId
    },
  };

  const pythonUrl = `${agentServiceUrl()}/sip/dispatch-rule/create`;

  try {
    const response = await axios.post(pythonUrl, payload, {
      headers: { "accept": "application/json" }
    });

    res.status(200).json({
      success: true,
      data: response?.data?.data,
      message: "Dispatch rule created successfully"
    });

  } catch (error) {
    throw new ErrorHandler(400, "Failed to create dispatch rule");
  }
};

export const startInbound = async (req, res) => {
  const {
    assistantId,
    agentName,
    loadThreshold,
    numIdleProcesses,
    maxConcurrentJobs,
    phoneNumber
  } = req.body;

  if (!assistantId || !agentName || !phoneNumber) {
    throw new ErrorHandler(400, "assistantId, agentName and phoneNumber are required");
  }

  const assistant = await Flow.findOne({ _id: assistantId, user_id: req.user._id }).select('_id paused').lean();
  if (!assistant) throw new ErrorHandler(404, 'Assistant not found');
  if (assistant.paused) throw new ErrorHandler(400, 'Assistant is paused');

  // Inbound lines must not start on an empty wallet; per-call usage still
  // settles post-hoc through the shared reconciler.
  await assertSufficientCredits(req.user._id);

  const payload = {
    agent_id: assistantId,
    agent_name: agentName,
    load_threshold: loadThreshold || 0.9,
    num_idle_processes: numIdleProcesses,
    max_concurrent_jobs: maxConcurrentJobs,
    phone_number: phoneNumber
  };

  const pythonUrl = `${agentServiceUrl()}/telephony/inbound/start`;

  try {
    const response = await axios.post(pythonUrl, payload, {
      headers: { "accept": "application/json" }
    });

    res.status(200).json({
      success: true,
      data: response?.data,
      message: "Inbound service started successfully"
    });

  } catch (error) {
    throw new ErrorHandler(400, "Failed to start inbound");
  }

};

export const stopInbound = async (req, res) => {
  const { sessionId } = req.body;

  if (!sessionId) {
    throw new ErrorHandler(400, "sessionId is required");
  }

  await assertOwnedInboundSession(sessionId, req.user._id);

  const pythonUrl = `${agentServiceUrl()}/telephony/inbound/stop?session_id=${sessionId}`;

  const response = await axios.post(pythonUrl, {}, {
    headers: { "accept": "application/json" }
  });

  res.status(200).json({
    success: true,
    data: response?.data,
    message: "Inbound service stopped successfully"
  });
};

export const getAvailableInboundTrunks = async (req, res) => {
  const { user } = req;
  const pythonUrl = `${agentServiceUrl()}/telephony/inbound/list?only_active=false`;

  const agentList = await Flow.find({
    user_id: user._id
  })

  try {
    const response = await axios.get(pythonUrl, {
      headers: { "accept": "application/json" }
    });

    res.status(200).json({
      success: true,
      data: response?.data?.agents.filter(agent =>
        agentList?.find(assistant => agent.agent_id === assistant?._id?.toString())
      ),
      message: "Active inbound trunks retrieved successfully"
    });
  } catch (error) {
    throw new ErrorHandler(400, "Failed to get active inbound trunks");
  }
};

export const resumeInboundTrunks = async (req, res) => {
  const { sessionId } = req.query;
  if (!sessionId) throw new ErrorHandler(400, "sessionId is required");
  await assertOwnedInboundSession(sessionId, req.user._id);
  const pythonUrl = `${agentServiceUrl()}/telephony/inbound/resume?session_id=${sessionId}`;

  try {
    const response = await axios.post(pythonUrl, {
      headers: { "accept": "application/json" }
    });

    res.status(200).json({
      success: true,
      data: response?.data,
      message: "Inbound trunk resumed successfully"
    });
  } catch (error) {
    throw new ErrorHandler(400, "Failed to resume inbound trunk");
  }
};

export const deleteInboundDispatch = async (req, res) => {
  const { agentId } = req.query;
  if (!agentId) throw new ErrorHandler(400, "agentId is required");
  const flow = await Flow.findOne({ _id: agentId, user_id: req.user._id }).select('_id').lean();
  if (!flow) throw new ErrorHandler(404, "Assistant not found");
  const pythonUrl = `${agentServiceUrl()}/sip/dispatch-rules/delete-by-agent?agent_id=${agentId}`;

  try {
    const response = await axios.post(pythonUrl, {
      headers: { "accept": "application/json" }
    });

    res.status(200).json({
      success: true,
      data: null,
      message: "Inbound dispatch rule deleted successfully"
    });
  } catch (error) {
    throw new ErrorHandler(400, "Failed to delete inbound dispatch rule");
  }
};

const assertOwnedInboundSession = async (sessionId, owner) => {
  const pythonUrl = `${agentServiceUrl()}/telephony/inbound/list?only_active=false`;
  const response = await axios.get(pythonUrl, { headers: { "accept": "application/json" } });
  const session = response?.data?.agents?.find((agent) => agent.session_id === sessionId);
  if (!session) throw new ErrorHandler(404, "Inbound session not found");
  const flow = await Flow.exists({ _id: session.agent_id, user_id: owner });
  if (!flow) throw new ErrorHandler(404, "Inbound session not found");
  return session;
};
