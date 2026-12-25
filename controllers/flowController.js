import axios from 'axios';
import mongoose from 'mongoose';
import Flow from '../models/Flow.js';
import User from '../models/User.js';
import Config from '../models/ProviderConfig.js';
import SipTrunk from '../models/SipTrunk.js';
import { updateWebSocketConnection } from '../config/websocket.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { getCached, setCached, deleteCached } from '../config/cached.js';
import { agentServiceUrl } from '../config/agentService.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import StaticAudioAsset from '../models/StaticAudioAsset.js';
import { cloudinaryDeliverySignature, referencedAssetIds, staticCallsEnabled, validateStaticFlow } from '../utils/staticFlow.js';


const compileFlow=async(req,res)=>{
  const user_id=req.user._id;
  const{custom_functions}=req.body;

    try {
   

      const requestBody = { custom_functions };

      if (
        !custom_functions ||
        typeof custom_functions !== 'object' ||
        !custom_functions.name ||
        !custom_functions.description ||
        !custom_functions.code
      ) {
        return res.status(400).json({
          success: false,
          message: 'custom_functions must be an object with name, description, and code fields'
        });
      }

      const compilationResults = await axios.post(
        `${agentServiceUrl()}/v1/compile`,
        custom_functions,
        { headers: { 'Content-Type': 'application/json' } }
      );
      console.log('Compilation results:', compilationResults.data);

      if (!compilationResults.data || compilationResults.data.status !== 'success') {
        return res.status(500).json({
          success: false,
          message: 'Flow created but compilation failed',
          compilation: compilationResults.data
        });
      }

      return res.status(201).json({
      success: true,
      message: 'Flow created and compilation triggered successfully',
      data: {
        compilation: compilationResults.data
      }
      });
    } catch (error) {
      console.error('Error compiling agent:', error.response?.data || error.message);
      return res.status(500).json({
      success: false,
      message: 'Flow created but failed to trigger compilation',
      error: error.response?.data || error.message
      });
    }
}

const createOrUpdateWorkflow = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  const { flowData } = req.body;

  if (flowData._id) {
    await setCached(`active_workflow:${user_id}`, flowData._id, 3600);
  }

  if (!user_id) {
    throw new ErrorHandler(400, 'User ID is required');
  }

  if (!flowData || Object.keys(flowData).length === 0) {
    throw new ErrorHandler(400, 'Flow data is required');
  }

  const {
    _id,
    flow_id,
    entry_node,
    global_settings,
    custom_functions,
    flow_type,
    outbound_mode,
    static_flow,
    nodes,
    edges,
    production,
    call_transfer_number,
  } = flowData;

  if (!global_settings || Object.keys(global_settings).length === 0) {
    throw new ErrorHandler(400, 'Global settings are required');
  }

  if(!global_settings.global_prompt) {
    throw new ErrorHandler(400, 'Prompt is required');
  }

  if (!entry_node) {
    throw new ErrorHandler(400, 'Entry node is required');
  }

  let userConfig = await Config.findOne({ owner: user_id });

  // Out-of-the-box fallback: a user with no provider config of their own
  // inherits the workspace config (the karenkure/Kare & Kure setup) instead of
  // being blocked from ever building an agent. User's own config always wins
  // for providers they configured.
  const WORKSPACE_CONFIG_ID = '6a8ea67d0e7837d26e3742e3';
  if (!userConfig) {
    userConfig = await Config.findById(WORKSPACE_CONFIG_ID).lean();
  } else {
    const ws = await Config.findById(WORKSPACE_CONFIG_ID).lean();
    if (ws) {
      userConfig = {
        ...userConfig.toObject ? userConfig.toObject() : userConfig,
        llms: (userConfig.llms?.length ? userConfig.llms : ws.llms) || [],
        stts: (userConfig.stts?.length ? userConfig.stts : ws.stts) || [],
        ttss: (userConfig.ttss?.length ? userConfig.ttss : ws.ttss) || [],
        realtimeapis: (userConfig.realtimeapis?.length ? userConfig.realtimeapis : ws.realtimeapis) || [],
      };
    }
  }
  if (!userConfig) {
    throw new ErrorHandler(404, 'Provider configuration not found. Please configure your providers first.');
  }

  // Auto-wire providers at creation time: "Build my employee" must never
  // fail on missing providers. Fill each gap from the user's own config,
  // then the workspace config, then hardcoded karenkure-canonical values.
  // Users who pick explicitly are untouched. No seeding, no backfill.
  const firstProvider = (list, provider) =>
    (Array.isArray(list) ? list : []).find(e => e.provider === provider) || (Array.isArray(list) && list.length > 0 ? list[0] : null);

  // House standard (Tarani/Janaki): every new agent gets this trio.
  // google/gemini-2.5-flash + deepgram/nova-3/te + cartesia/sonic-3.5/te-IN.
  // Anything else (e.g. gemini-3.1-flash-lite, gpt-4, nova-2) 404s or breaks
  // Telugu calls, so force-repair here. User config only supplies API keys.
  if (!global_settings.llm) global_settings.llm = {};
  global_settings.llm.provider = 'google';
  global_settings.llm.model = 'gemini-2.5-flash';

  if (!global_settings.stt) global_settings.stt = {};
  global_settings.stt.provider = 'deepgram';
  global_settings.stt.model = 'nova-3';
  global_settings.stt.language = 'te';

  if (!global_settings.tts) global_settings.tts = {};
  global_settings.tts.provider = 'cartesia';
  global_settings.tts.model = 'sonic-3.5';
  global_settings.tts.language = 'te-IN';
  global_settings.tts.voice = '56e35e2d-6eb6-4226-ab8b-9776515a7094';

  // Never auto-fill realtime: the LLM+STT+TTS trio is always wired above, so
  // realtime stays untouched — a providerless/empty realtime block is dropped
  // entirely to avoid python's "provider without model" validation error.
  if (global_settings.realtime && !global_settings.realtime.provider) {
    delete global_settings.realtime;
  }

  // VAD/temperature defaults from karenkure (tuned for Telugu phone calls).
  if (!global_settings.speech_settings) global_settings.speech_settings = {};
  const ss = global_settings.speech_settings;
  if (ss.vad_min_speech_duration == null) ss.vad_min_speech_duration = 0.12;
  if (ss.vad_min_silence_duration == null) ss.vad_min_silence_duration = 0.35;
  if (ss.vad_prefix_padding_duration == null) ss.vad_prefix_padding_duration = 0.3;
  if (ss.vad_max_buffered_speech == null) ss.vad_max_buffered_speech = 60;
  if (ss.vad_activation_threshold == null) ss.vad_activation_threshold = 0.6;
  if (ss.vad_sample_rate == null) ss.vad_sample_rate = 8000;
  if (global_settings.temperature == null) global_settings.temperature = 0.35;
  if (global_settings.timeout_seconds == null) global_settings.timeout_seconds = 20;

  // Classic trio always wins: the installed realtime plugin is incompatible
  // with the LiveKit server (1007/media_chunks) — any realtime block means
  // a silent call. Drop it so the fully-wired trio below always runs.
  // Re-enable when livekit-plugins-google is upgraded.
  if (global_settings.realtime) delete global_settings.realtime;

  const hasTraditionalConfig =
    global_settings?.llm?.provider &&
    global_settings?.llm?.model &&
    global_settings?.stt?.provider &&
    global_settings?.stt?.model &&
    global_settings?.stt?.language &&
    global_settings?.tts?.provider &&
    global_settings?.tts?.model &&
    global_settings?.tts?.language;

  const hasRealtimeConfig =
    global_settings?.realtime?.provider &&
    global_settings?.realtime?.model;

  if (!hasTraditionalConfig && !hasRealtimeConfig) {
    throw new ErrorHandler(400, 'Either (LLM + STT + TTS) or RealtimeAPI configuration is required');
  }

  let llmConfig, sttConfig, ttsConfig, realtimeConfig;

  if (hasTraditionalConfig) {
    if (!global_settings?.llm?.provider || !global_settings?.llm?.model) {
      throw new ErrorHandler(400, 'LLM provider and model are required');
    }

    if (!global_settings?.stt?.provider || !global_settings?.stt?.model || !global_settings?.stt?.language) {
      throw new ErrorHandler(400, 'STT provider, model, and language are required');
    }

    if (!global_settings?.tts?.provider || !global_settings?.tts?.model || !global_settings?.tts?.language) {
      throw new ErrorHandler(400, 'TTS provider, model, and language are required');
    }

    llmConfig = userConfig?.llms?.find(llm => llm.provider === global_settings?.llm?.provider);
    if (!llmConfig) {
      throw new ErrorHandler(404, `LLM provider '${global_settings?.llm?.provider}' not configured. Please add this provider first.`);
    }

    sttConfig = userConfig?.stts?.find(stt => stt.provider === global_settings?.stt?.provider);
    if (!sttConfig) {
      throw new ErrorHandler(404, `STT provider '${global_settings?.stt?.provider}' not configured. Please add this provider first.`);
    }

    ttsConfig = userConfig?.ttss?.find(tts => tts.provider === global_settings?.tts?.provider);
    if (!ttsConfig) {
      throw new ErrorHandler(404, `TTS provider '${global_settings?.tts?.provider}' not configured. Please add this provider first.`);
    }
  }

  if (hasRealtimeConfig) {
    if (!global_settings?.realtime?.provider || !global_settings?.realtime?.model) {
      throw new ErrorHandler(400, 'RealtimeAPI provider and model are required');
    }

    realtimeConfig = userConfig?.realtimeapis?.find(
      rt => rt.provider === global_settings?.realtime?.provider
    );
    if (!realtimeConfig) {
      throw new ErrorHandler(404, `RealtimeAPI provider '${global_settings?.realtime?.provider}' not configured. Please add this provider first.`);
    }
  }

  let processedTtsApiKey;
  if (hasTraditionalConfig) {
    processedTtsApiKey = ttsConfig?.api_key;

 
    if (typeof processedTtsApiKey === 'string' && processedTtsApiKey.includes('service_account')) {
    try {
      processedTtsApiKey = JSON.parse(processedTtsApiKey);

  
      const requiredFields = [
        'type',
        'project_id',
        'private_key_id',
        'private_key',
        'client_email',
        'client_id',
        'auth_uri',
        'token_uri',
        'auth_provider_x509_cert_url',
        'client_x509_cert_url',
        'universe_domain'
      ];

      const missingFields = requiredFields.filter(field => !processedTtsApiKey[field]);
      if (missingFields.length > 0) {
        throw new ErrorHandler(400, `Missing required TTS service account fields: ${missingFields.join(', ')}`);
      }

      if (processedTtsApiKey.type !== 'service_account') {
        throw new ErrorHandler(400, 'TTS API key must be a valid Google Cloud service account');
      }
    } catch (parseError) {
      if (parseError instanceof ErrorHandler) {
        throw parseError;
      }
      throw new ErrorHandler(400, `Invalid stored TTS API key format: ${parseError.message}`);
    }
  }
  
  else if (typeof processedTtsApiKey === 'object' && processedTtsApiKey !== null) {
    if (processedTtsApiKey.type === 'service_account') {
      const requiredFields = [
        'type',
        'project_id',
        'private_key_id',
        'private_key',
        'client_email',
        'client_id'
      ];

      const missingFields = requiredFields.filter(field => !processedTtsApiKey[field]);
      if (missingFields.length > 0) {
        throw new ErrorHandler(400, `Missing required TTS service account fields: ${missingFields.join(', ')}`);
      }
    }
  }
  }

  const updatedGlobalSettings = {
    ...global_settings,
    call_settings: {
      ...global_settings?.call_settings,
      transfer_to_human: global_settings?.call_settings?.transfer_to_human ?? false
    }
  };

  if (hasTraditionalConfig) {
    updatedGlobalSettings.llm = {
      ...global_settings?.llm,
      api_key: llmConfig?.api_key
    };
    updatedGlobalSettings.stt = {
      ...global_settings?.stt,
      api_key: sttConfig?.api_key
    };
    updatedGlobalSettings.tts = {
      ...global_settings?.tts,
      api_key: processedTtsApiKey
    };
  }

  if (hasRealtimeConfig) {
    updatedGlobalSettings.realtime = {
      ...global_settings?.realtime,
      api_key: realtimeConfig?.api_key
    };
  }

  // Provider credentials live in provider settings, not on each agent. Keep
  // them out of saved flows; the voice service resolves current keys at call
  // time so key rotations apply without rebuilding every agent.
  for (const section of ['llm', 'stt', 'tts', 'realtime']) {
    if (updatedGlobalSettings[section]) {
      updatedGlobalSettings[section] = { ...updatedGlobalSettings[section] };
      delete updatedGlobalSettings[section].api_key;
    }
  }



  if (!updatedGlobalSettings.timeout_seconds) {
    updatedGlobalSettings.timeout_seconds = 20;
  }

  const workflowData = {
    user_id,
    flow_id: flow_id || (production ? new mongoose.Types.ObjectId().toString() : undefined),
    entry_node,
    global_settings: updatedGlobalSettings,
    outbound_mode: ['conversational', 'static'].includes(outbound_mode) ? outbound_mode : 'conversational',
    static_flow: static_flow || { version: 1, steps: [] },
    custom_functions,
    flow_type,
    nodes,
    edges,
    call_transfer_number: call_transfer_number ? String(call_transfer_number).trim() : undefined,
    production,
    updatedAt: new Date(),
  };

  // Shared workspace line (Plivo default): every employee carries the
  // owner's default trunk + number, so no per-employee number assignment
  // is needed. Stamped at creation (not only production) so the builder
  // shows the line immediately. getSipTrunkIdByEmail prefers Plivo.
  if (req.user?.email && !workflowData.sip_trunk_id) {
    try {
      const trunkId = await SipTrunk.getSipTrunkIdByEmail(req.user.email);
      if (trunkId) {
        workflowData.sip_trunk_id = trunkId;
        const trunk = await SipTrunk.findOne({ sip_trunk_id: trunkId })
          .select('phone_number phoneNumber number').lean();
        const num = trunk?.phone_number || trunk?.phoneNumber || trunk?.number;
        if (num) workflowData.phone_number = num;
      }
    } catch (e) {
      console.error('Trunk auto-stamp failed (non-fatal):', e.message);
    }
  }

  let workflow;
  let statusCode = 201;
  let message = '';
  let responseData = { id: '' };

  if (production === false) {
    
    workflow = await Flow.findOneAndUpdate(
        { user_id, production: false },
        workflowData,
        { new: true, upsert: true, runValidators: true }
    );

    try {
      const pythonServiceUrl=agentServiceUrl()
      console.log(`Calling start-agent endpoint for workflow ID: ${workflow._id}`);
      const response = await axios.post(
          `${pythonServiceUrl}/v1/start-agent/${workflow._id.toString()}`,
          { headers: { 'Content-Type': 'application/json' } }
      );

      const agentResponseData = response.data;

      if (!agentResponseData.status || !agentResponseData.ws_token || !agentResponseData.room_name) {
        throw new ErrorHandler(500, 'Invalid room creation response - missing required fields');
      }

      try {
        console.log('Updating WebSocket with agent_id:', workflow._id.toString(), 'ws_token:', agentResponseData.ws_token);
        await updateWebSocketConnection(workflow._id.toString(), agentResponseData.ws_token);
      } catch (wsError) {
        console.error('Error updating WebSocket connection:', wsError);
        throw new ErrorHandler(500, `Workflow saved and agent started, but failed to update WebSocket connection: ${wsError.message}`);
      }

      statusCode = 200;
      message = 'Workflow updated/created and agent started successfully (dev)';
      responseData = {
        id: workflow._id.toString(),
        agent_id: workflow._id.toString(),
        ws_token: agentResponseData.ws_token,
        token: agentResponseData.token,
        room_name: agentResponseData.room_name,
      };
    } catch (agentError) {
      console.error('Error starting agent:', agentError);
      if (agentError instanceof ErrorHandler) throw agentError;
      throw new ErrorHandler(500, `Workflow saved but failed to start agent: ${agentError.response?.data?.detail || agentError.message}`);
    }
  } else {
    if (_id && flow_id) {
      workflow = await Flow.findOne({ _id, user_id, production: true });
      if (!workflow) {
        throw new ErrorHandler(404, 'Workflow not found');
      }
      workflow = await Flow.findOneAndUpdate(
          { _id, user_id, production: true },
          { ...workflowData, flow_id },
          { new: true, runValidators: true }
      );
      statusCode = 200;
      message = 'Workflow updated successfully';
    } else if (flow_id) {
      const existingFlow = await Flow.findOne({ user_id, flow_id, production: true });
      if (existingFlow) {
        throw new ErrorHandler(400, 'Flow ID already exists');
      }
      workflowData.flow_id = flow_id;
      workflow = new Flow(workflowData);
      await workflow.save();
      message = 'Workflow created successfully';
    } else {
      workflowData.flow_id = new mongoose.Types.ObjectId().toString();
      workflow = new Flow(workflowData);
      await workflow.save();
      message = 'Workflow created successfully';
    }
    responseData = { id: workflow._id.toString() };
  }

  return res.status(statusCode).json({
    success: true,
    message,
    data: responseData,
  });
});

const getAllWorkflows = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;

  if (!user_id) {
    throw new ErrorHandler(400, 'User ID is required');
  }

  const userExist = await User.findOne({ _id: user_id });
  if (!userExist) {
    throw new ErrorHandler(404, 'User not found');
  }

  const workflows = await Flow.find({ user_id }).sort({ updatedAt: -1 });

  // Draft scratchpads (production:false) carry raw ObjectId names. Give them
  // a display name and an is_draft flag so the FE can badge them instead of
  // rendering cryptic hex strings on the roster.
  const workflowData = workflows.map((workflow) => {
    const isDraft = workflow.production === false;
    const rawName = workflow.flow_id || '';
    const looksLikeId = /^[0-9a-f]{24}$/i.test(rawName);
    return {
      _id: workflow._id.toString(),
      flow_id: isDraft && (!rawName || looksLikeId) ? 'Untitled draft' : rawName,
      is_draft: isDraft,
      nodes: workflow?.nodes,
      edges: workflow?.edges,
      production: workflow.production,
      flow_type: workflow?.flow_type,
      global_settings: workflow?.global_settings,
      vector_store_id: workflow.global_settings?.vector_store_id || '',
      custom_functions: workflow?.custom_functions,
      campaignNames: workflow?.campaignNames,
      call_transfer_number: workflow?.call_transfer_number || '',
      phone_number: workflow?.phone_number || '',
      paused: workflow.paused === true,
      role: workflow?.role || '',
      outbound_mode: workflow?.outbound_mode || 'conversational',
      static_flow: workflow?.static_flow || { version: 1, steps: [] },
      createdAt: workflow.createdAt,
      updatedAt: workflow.updatedAt,
    };
  });


  return res.status(200).json({
    success: true,
    message: 'Workflows retrieved successfully',
    data: workflowData,
  });
});

// Pause / resume an employee. Paused flows are skipped by every dial path
// (batch, instant, callbacks, inbound config); manual test calls still work.
const setPaused = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  const { flow_id, paused } = req.body || {};
  if (!user_id) throw new ErrorHandler(400, 'User ID is required');
  if (!flow_id) throw new ErrorHandler(400, 'flow_id is required');
  if (typeof paused !== 'boolean') throw new ErrorHandler(400, 'paused must be boolean');

  const workflow = await Flow.findOneAndUpdate(
    { _id: flow_id, user_id },
    { paused, updatedAt: new Date() },
    { new: true, runValidators: true }
  );
  if (!workflow) throw new ErrorHandler(404, 'Workflow not found');

  return res.status(200).json({
    success: true,
    data: { id: workflow._id.toString(), paused: workflow.paused === true },
  });
});

const getWorkflowById = ErrorWrapper(async (req, res) => {
  const { flow_id } = req.body;
  const user_id = req.user._id;

  if (!user_id || !flow_id) {
    throw new ErrorHandler(400, 'User ID and Flow ID are required');
  }

  const flowData = await Flow.findOne({ user_id, _id: flow_id });
  if (!flowData) {
    throw new ErrorHandler(404, 'Workflow not found');
  }

 
  const sanitizedGlobalSettings = JSON.parse(JSON.stringify(flowData.global_settings || {}));
  if (sanitizedGlobalSettings.llm && sanitizedGlobalSettings.llm.api_key) {
    sanitizedGlobalSettings.llm.api_key = '***';
  }
  if (sanitizedGlobalSettings.stt && sanitizedGlobalSettings.stt.api_key) {
    sanitizedGlobalSettings.stt.api_key = '***';
  }
  if (sanitizedGlobalSettings.tts && sanitizedGlobalSettings.tts.api_key) {
    sanitizedGlobalSettings.tts.api_key = '***';
  }

  return res.status(200).json({
    success: true,
    message: 'Workflow retrieved successfully',
    data: {
      _id: flowData._id.toString(),
      flow_id: flowData.flow_id,
      entry_node: flowData.entry_node,
      global_settings: sanitizedGlobalSettings,
      nodes: flowData?.nodes,
      edges: flowData?.edges,
      custom_functions: flowData?.custom_functions,
      call_transfer_number: flowData?.call_transfer_number || "",
      phone_number: flowData?.phone_number || "",
      paused: flowData.paused === true,
      role: flowData?.role || "",
      production: flowData.production,
      outbound_mode: flowData.outbound_mode || 'conversational',
      static_flow: flowData.static_flow || { version: 1, steps: [] },
      campaignNames:flowData?.campaignNames,
      createdAt: flowData.createdAt,
      updatedAt: flowData.updatedAt,
    
    },
  });
});

const updateStaticFlow = ErrorWrapper(async (req, res) => {
  if (!staticCallsEnabled()) throw new ErrorHandler(404, 'Static audio calls are not enabled.');
  const outbound_mode = req.body?.outbound_mode || 'static';
  if (!['conversational', 'static'].includes(outbound_mode)) throw new ErrorHandler(400, 'Call mode must be conversational or static.');
  const flow = await Flow.findOne({ _id: req.params.agentId, user_id: req.user._id });
  if (!flow) throw new ErrorHandler(404, 'Employee not found.');

  if (outbound_mode === 'conversational') {
    flow.outbound_mode = 'conversational';
    flow.updatedAt = new Date();
    await flow.save();
    return res.json({ success: true, data: { outbound_mode: flow.outbound_mode, static_flow: flow.static_flow } });
  }

  const staticFlow = req.body?.static_flow;
  const assetIds = referencedAssetIds(staticFlow);
  if (assetIds.some((id) => !mongoose.isValidObjectId(id))) throw new ErrorHandler(400, 'Static flow contains an invalid audio asset.');
  const assets = await StaticAudioAsset.find({ _id: { $in: assetIds }, owner: req.user._id }).lean();
  const validation = validateStaticFlow(staticFlow, new Map(assets.map((asset) => [String(asset._id), asset])));
  if (validation.errors.length) throw new ErrorHandler(400, validation.errors.join(' '));

  flow.outbound_mode = 'static';
  flow.static_flow = {
    version: 1,
    steps: staticFlow.steps,
    ...(staticFlow.default_invalid_audio_asset_id ? { default_invalid_audio_asset_id: String(staticFlow.default_invalid_audio_asset_id) } : {}),
    ...(staticFlow.repeat_digit !== undefined && staticFlow.repeat_digit !== null && String(staticFlow.repeat_digit) !== '' ? { repeat_digit: String(staticFlow.repeat_digit) } : {}),
    audio_assets: assets.map((asset) => ({
      id: String(asset._id), public_id: asset.publicId, version: asset.version,
      format: asset.format, duration_seconds: asset.durationSeconds, checksum: asset.checksum,
      cloud_name: process.env.CLOUD_NAME, delivery_signature: cloudinaryDeliverySignature(asset),
    })),
    worst_case_duration_seconds: validation.durationSeconds,
  };
  flow.updatedAt = new Date();
  await flow.save();
  return res.json({ success: true, data: { outbound_mode: flow.outbound_mode, static_flow: flow.static_flow } });
});

// Static employees are intentionally created without AI provider settings.
// Keep this separate from the conversational creation endpoint, which has
// provider validation and auto-wiring that static calls do not need.
const createStaticWorkflow = ErrorWrapper(async (req, res) => {
  if (!staticCallsEnabled()) throw new ErrorHandler(404, 'Static audio calls are not enabled.');
  const user_id = req.user?._id;
  if (!user_id) throw new ErrorHandler(400, 'User ID is required');

  const flow = await Flow.create({
    user_id,
    flow_id: `static_${new mongoose.Types.ObjectId().toString()}`,
    flow_type: 'static-ivr',
    entry_node: 'static_start',
    global_settings: {},
    nodes: [],
    edges: [],
    production: true,
    outbound_mode: 'static',
    static_flow: { version: 1, steps: [] },
  });

  return res.status(201).json({ success: true, data: { id: flow._id.toString() } });
});

const renameWorkflow = ErrorWrapper(async (req, res) => {
  const name = String(req.body?.flow_id || req.body?.name || '').trim();
  if (!name) throw new ErrorHandler(400, 'Employee name is required.');
  const flow = await Flow.findOneAndUpdate(
    { _id: req.params.agentId, user_id: req.user._id },
    { flow_id: name, updatedAt: new Date() },
    { new: true, runValidators: true, select: '_id flow_id' },
  );
  if (!flow) throw new ErrorHandler(404, 'Employee not found.');
  return res.json({ success: true, data: { id: flow._id.toString(), flow_id: flow.flow_id } });
});

const deleteWorkflow = ErrorWrapper(async (req, res) => {
  const { flow_id } = req.body;
  const user_id = req.user._id;

  if (!user_id || !flow_id) {
    throw new ErrorHandler(400, 'User ID and Flow ID are required');
  }

  const userExist = await User.findOne({ _id: user_id });
  if (!userExist) {
    throw new ErrorHandler(404, 'User not found');
  }

  const deletedFlow = await Flow.findOneAndDelete({ user_id, _id: flow_id });
  if (!deletedFlow) {
    throw new ErrorHandler(404, 'Workflow not found');
  }

  return res.status(200).json({
    success: true,
    message: 'Workflow deleted successfully',
    data: null,
  });
});

const disconnectFromRoom = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  
  const agentId = await Flow.findOne({ user_id, production: false });
  console.log("Disconnecting agent with ID:", agentId);

  if (!user_id) {
    throw new ErrorHandler(400, 'User ID is required');
  }

  if (!agentId) {
    throw new ErrorHandler(400, 'No active workflow session found');
  }

  try {
    const pythonServiceUrl = agentServiceUrl();
    const response = await axios.post(
      `${pythonServiceUrl}/v1/stop-agent/${agentId._id}`,
      {},
      { headers: { 'Content-Type': 'application/json' } }
    );

    if (!response.data.status) {
      throw new ErrorHandler(500, 'Failed to stop agent');
    }

    return res.status(200).json({
      success: true,
      message: 'Successfully disconnected from room',
      data: null,
    });
  } catch (error) {
    console.error('Error stopping agent:', error);
    if (error instanceof ErrorHandler) {
      throw error;
    }
    throw new ErrorHandler(500, `Failed to stop agent: ${error.message}`);
  }
});

// Bind a provisioned trunk number to a flow so outbound dials present it as
// Caller ID and inbound on that number routes to this flow. Owner-scoped.
const bindFlowNumber = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  const { flow_id, phone_number, sip_trunk_id } = req.body || {};

  if (!user_id) throw new ErrorHandler(400, 'User ID is required');
  if (!flow_id) throw new ErrorHandler(400, 'flow_id is required');
  const normalized = normalizePhoneNumber(phone_number);
  if (!normalized) throw new ErrorHandler(400, 'Valid phone_number is required');

  const workflow = await Flow.findOneAndUpdate(
    { _id: flow_id, user_id },
    {
      phone_number: normalized,
      ...(sip_trunk_id ? { sip_trunk_id: String(sip_trunk_id) } : {}),
      updatedAt: new Date(),
    },
    { new: true, runValidators: true }
  );
  if (!workflow) throw new ErrorHandler(404, 'Workflow not found');

  return res.status(200).json({
    success: true,
    message: 'Number bound successfully',
    data: { id: workflow._id.toString(), phone_number: workflow.phone_number },
  });
});

const unbindFlowNumber = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  const { flow_id } = req.body || {};

  if (!user_id) throw new ErrorHandler(400, 'User ID is required');
  if (!flow_id) throw new ErrorHandler(400, 'flow_id is required');

  const workflow = await Flow.findOneAndUpdate(
    { _id: flow_id, user_id },
    { phone_number: "", sip_trunk_id: "", updatedAt: new Date() },
    { new: true, runValidators: true }
  );
  if (!workflow) throw new ErrorHandler(404, 'Workflow not found');

  return res.status(200).json({
    success: true,
    message: 'Number unbound successfully',
    data: { id: workflow._id.toString() },
  });
});

// Smart follow-ups: apply automatic callback capture to all live employees.
// Read-modify-save per flow (few per user) so nested call_settings survive
// regardless of schema strictness.
const setSmartCallbacks = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') throw new ErrorHandler(400, 'enabled must be boolean');

  const flows = await Flow.find({ user_id, production: true }).select('_id global_settings');
  let updated = 0;
  for (const flow of flows) {
    const gs = flow.global_settings && typeof flow.global_settings === 'object' ? flow.global_settings : {};
    const callSettings = gs.call_settings && typeof gs.call_settings === 'object' ? gs.call_settings : {};
    if (callSettings.callback_scheduling === enabled) continue;
    flow.global_settings = {
      ...gs,
      call_settings: { ...callSettings, callback_scheduling: enabled },
    };
    flow.updatedAt = new Date();
    await flow.save();
    updated += 1;
  }

  await User.findByIdAndUpdate(user_id, { $set: { 'smartFollowups.autoCallbacks': enabled } });
  await deleteCached(`user:${user_id}`);

  return res.status(200).json({ success: true, data: { enabled, flowsUpdated: updated } });
});

// Draft-vs-live status for the publish banner: the single per-user draft doc
// vs the most recently published live flow. No schema changes.
const getDraftStatus = ErrorWrapper(async (req, res) => {
  const user_id = req.user?._id;
  if (!user_id) throw new ErrorHandler(400, 'User ID is required');

  const [draft, latestLive] = await Promise.all([
    Flow.findOne({ user_id, production: false }).select('updatedAt').lean(),
    Flow.findOne({ user_id, production: true }).sort({ updatedAt: -1 }).select('updatedAt').lean(),
  ]);

  const draftAt = draft?.updatedAt ? new Date(draft.updatedAt) : null;
  const liveAt = latestLive?.updatedAt ? new Date(latestLive.updatedAt) : null;

  return res.status(200).json({
    success: true,
    data: {
      hasDraft: !!draft,
      draftUpdatedAt: draftAt,
      latestLiveUpdatedAt: liveAt,
      unpublishedChanges: !!draftAt && (!liveAt || draftAt > liveAt),
    },
  });
});

export { createOrUpdateWorkflow, getAllWorkflows, getWorkflowById, deleteWorkflow, disconnectFromRoom,compileFlow, bindFlowNumber, unbindFlowNumber, getDraftStatus, setSmartCallbacks, setPaused, updateStaticFlow, createStaticWorkflow, renameWorkflow };
