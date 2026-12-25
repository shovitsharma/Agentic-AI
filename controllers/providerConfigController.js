import Config from '../models/ProviderConfig.js';
import LLM from '../models/LLM.js';
import STT from '../models/STT.js';
import TTS from '../models/TTS.js';
import RealtimeAPI from '../models/RealtimeAPI.js';
import Voice from '../models/Voice.js';
import Flow from '../models/Flow.js';
import crypto from 'crypto';
import { SAFE_DEFAULTS, KNOWN, REPAIR_MODEL, WORKSPACE_CONFIG_ID, effectiveDefaults, voiceCompatible, resolveFlowTts } from '../utils/providerDefaults.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';

const providerConfigController = {

 _getEncryptionKey: () => {
    const sharedSecret = process.env.API_KEY_SECRET;
    if (!sharedSecret || sharedSecret.length < 32) {
      throw new Error('API_KEY_SECRET env var must be at least 32 characters long for AES-256 encryption.');
    }
    return crypto.createHash('sha256').update(sharedSecret).digest();
  },

_encryptApiKey: (value) => {
  if (value === undefined || value === null) return value;
  const plaintext = typeof value === 'object' ? JSON.stringify(value) : String(value);

  const encryptionKey = providerConfigController._getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${iv.toString('base64')}.${authTag.toString('base64')}.${encrypted.toString('base64')}`;
},

_decryptApiKey: (encryptedValue) => {
  if (!encryptedValue || typeof encryptedValue !== 'string') return encryptedValue;
  
  try {
    const parts = encryptedValue.split('.');
    if (parts.length !== 3) return encryptedValue;
    
    const encryptionKey = providerConfigController._getEncryptionKey();
    const iv = Buffer.from(parts[0], 'base64');
    const authTag = Buffer.from(parts[1], 'base64');
    const encrypted = Buffer.from(parts[2], 'base64');
    
    const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey, iv);
    decipher.setAuthTag(authTag);
    
    const decryptedBuffer = Buffer.concat([
      decipher.update(encrypted),
      decipher.final()
    ]);
    
    const decrypted = decryptedBuffer.toString('utf8');

    try {
      return JSON.parse(decrypted);
    } catch {
      return decrypted;
    }

  } catch (error) {
    console.error('Error decrypting API key:', error);
    return encryptedValue;
  }
}
,

  getAllVoices: async (req, res) => {
    try {
      const voices = await Voice.find({});
      res.json({ success: true, data: voices });
    } catch (error) {
      res.status(500).json({ success: false, message: 'Server error' });
    }
  },

  getUserProviderConfig: async (req, res) => {
    try {
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const decryptedConfig = providerConfigController._decryptConfigData(config);
      
      res.json({ success: true, data: decryptedConfig });
    } catch (error) {
      console.error('Error fetching config:', error);
      res.status(500).json({ success: false, message: 'Server error' });
    }
  },

  createProviderConfig: async (req, res) => {
    try {
      let config = await Config.findOne({ owner: req.user._id });
      let statusCode = 200;
      let message = 'Provider configuration retrieved successfully';
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
        statusCode = 201;
        message = 'Provider configuration created successfully';
      }
      
      const decryptedConfig = providerConfigController._decryptConfigData(config);
      
      res.status(statusCode).json({ success: true, message, data: decryptedConfig });
    } catch (error) {
      console.error('Error:', error);
      res.status(500).json({ success: false, message: 'Server error' });
    }
  },

  deleteProviderConfig: async (req, res) => {
    try {
      const config = await Config.findOneAndDelete({ owner: req.user._id });
      
      if (!config) {
        return res.status(404).json({ 
          success: false,
          message: 'Provider configuration not found for this user',
          data: null
        });
      }
      
      res.status(200).json({ 
        success: true,
        message: 'Provider configuration deleted successfully',
        data: null
      });
    } catch (err) {
      console.error('Error deleting provider config:', err);
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },
  
  // Workspace provider defaults: what inheriting flows resolve to at call
  // time (python provider_registry.py mirrors these rules). Flows pin with
  // global_settings.<section>.inherit === false; everything else follows.
  getWorkspaceDefaults: async (req, res, next) => {
    try {
      const ws = await Config.findById(WORKSPACE_CONFIG_ID).lean();
      res.status(200).json({ success: true, data: { defaults: effectiveDefaults(ws?.defaults) } });
    } catch (error) {
      next(error);
    }
  },

  // Save workspace defaults. ?dry_run=true previews per-flow impact without
  // writing. Validation mirrors the python resolver so previews match calls.
  updateWorkspaceDefaults: async (req, res, next) => {
    try {
      const dryRun = String(req.query.dry_run || '').toLowerCase() === 'true';
      const body = req.body?.defaults || req.body || {};
      const proposed = {};
      const repaired = [];
      for (const section of Object.keys(SAFE_DEFAULTS)) {
        const part = body[section];
        if (part === undefined) continue;
        if (!part || typeof part !== 'object') throw new ErrorHandler(400, `defaults.${section} must be an object.`);
        const provider = String(part.provider || '').toLowerCase().trim();
        if (!provider) throw new ErrorHandler(400, `defaults.${section}.provider is required.`);
        if (!KNOWN[section].includes(provider)) {
          throw new ErrorHandler(400, `Unknown ${section} provider '${part.provider}'. Known: ${KNOWN[section].join(', ')}.`);
        }
        const entry = { provider };
        const repairKey = `${section}:${provider}`;
        if (part.model && part.model !== REPAIR_MODEL[repairKey] && REPAIR_MODEL[repairKey]) {
          repaired.push(`${section}: model '${part.model}' repaired to '${REPAIR_MODEL[repairKey]}'`);
          entry.model = REPAIR_MODEL[repairKey];
        } else if (part.model) {
          entry.model = String(part.model);
        } else {
          entry.model = SAFE_DEFAULTS[section].model;
        }
        for (const key of ['language', 'voice']) {
          if (part[key]) entry[key] = String(part[key]);
          else if (SAFE_DEFAULTS[section][key]) entry[key] = SAFE_DEFAULTS[section][key];
        }
        proposed[section] = entry;
      }
      if (!Object.keys(proposed).length) throw new ErrorHandler(400, 'Nothing to update: send defaults.{llm,stt,tts}.');
      const ws = await Config.findById(WORKSPACE_CONFIG_ID).lean();
      const current = effectiveDefaults(ws?.defaults);
      const merged = { ...current, ...proposed };
      // TTS voice must belong to the chosen provider (sarvam persona ids vs
      // cartesia uuids); fail fast at save, not mid-call.
      if (proposed.tts?.voice) {
        if (!voiceCompatible(proposed.tts.provider, proposed.tts.voice)) {
          throw new ErrorHandler(400, `Voice '${proposed.tts.voice}' does not belong to provider '${proposed.tts.provider}'.`);
        }
      }
      const flows = await Flow.find({ outbound_mode: { $ne: 'static' } })
        .select('_id flow_id global_settings.tts').lean();
      const changed = [];
      let pinned = 0;
      for (const flow of flows) {
        const tts = flow?.global_settings?.tts || {};
        if (tts.inherit === false) { pinned += 1; continue; }
        const before = resolveFlowTts(tts, current);
        const after = resolveFlowTts(tts, merged);
        const diff = before.provider !== after.provider || before.model !== after.model
          || before.voice !== after.voice || (after.flags || []).length > 0;
        if (diff && changed.length < 200) {
          changed.push({
            flowId: String(flow._id),
            name: flow.flow_id || '',
            before: { provider: before.provider, model: before.model, voice: before.voice },
            after: { provider: after.provider, model: after.model, voice: after.voice },
            flags: after.flags || [],
          });
        }
      }
      const preview = {
        flowsScanned: flows.length,
        pinnedFlows: pinned,
        changedFlows: changed.length,
        changes: changed,
        repaired,
      };
      if (dryRun) return res.status(200).json({ success: true, data: { proposed: merged, preview } });
      await Config.findByIdAndUpdate(
        WORKSPACE_CONFIG_ID,
        { $set: Object.fromEntries(Object.entries(proposed).map(([s, v]) => [`defaults.${s}`, v])) },
        { upsert: true, new: true },
      );
      return res.status(200).json({ success: true, data: { proposed: merged, preview } });
    } catch (error) {
      next(error);
    }
  },

  getAvailableLLMProviders: async (req, res, next) => {
    try {
      const llmProviders = await LLM.find({});
      
      res.status(200).json({
        success: true,
        message: 'Available LLM providers retrieved successfully',
        data: {
          providers: llmProviders,
          count: llmProviders.length
        }
      });
    } catch (error) {
      next(error);
    }
  },

  getAvailableSTTProviders: async (req, res, next) => {
    try {
      const sttProviders = await STT.find({});
      
      res.status(200).json({
        success: true,
        message: 'Available STT providers retrieved successfully',
        data: {
          providers: sttProviders,
          count: sttProviders.length
        }
      });
    } catch (error) {
      next(error);
    }
  },

  getAvailableTTSProviders: async (req, res, next) => {
    try {
      const ttsProviders = await TTS.find({});
      
      res.status(200).json({
        success: true,
        message: 'Available TTS providers retrieved successfully',
        data: {
          providers: ttsProviders,
          count: ttsProviders.length
        }
      });
    } catch (error) {
      next(error);
    }
  },
  
  // Live voice names for a TTS provider, resolved with the workspace key.
  // Cartesia: List Voices API. Sarvam: static catalog (no list endpoint —
  // ids verified live before listing). Optional ?language=te-IN filters;
  // ?include=<id> pins extra ids even when they don't match the filter.
  // Never errors: callers fall back gracefully.
  getTTSProviderVoices: async (req, res, next) => {
    try {
      const provider = String(req.query.provider || 'cartesia').toLowerCase();
      if (provider === 'sarvam') {
        const { SARVAM_V4_VOICES, displayName } = await import('../utils/sarvamVoiceCatalog.js');
        const lang2 = String(req.query.language || '').split('-')[0].toLowerCase();
        const pinned = String(req.query.include || '').split(',').map(s => s.trim()).filter(Boolean);
        const out = [];
        const seen = new Set();
        for (const [tag, ids] of Object.entries(SARVAM_V4_VOICES)) {
          if (lang2 && tag !== lang2) continue;
          for (const id of ids) {
            seen.add(id);
            out.push({ id, name: displayName(id), language: tag, has_preview: true });
          }
        }
        for (const id of pinned) {
          if (!seen.has(id)) out.unshift({ id, name: displayName(id), language: '', has_preview: false });
        }
        return res.status(200).json({ success: true, data: { voices: out } });
      }
      if (provider !== 'cartesia') {
        return res.status(200).json({ success: true, data: { voices: [] } });
      }
      const WORKSPACE_CONFIG_ID = '6a8ea67d0e7837d26e3742e3';
      const own = await Config.findOne({ owner: req.user._id }).lean();
      const ws = await Config.findById(WORKSPACE_CONFIG_ID).lean();
      const entry = (own?.ttss || []).find(t => t.provider === 'cartesia')
        || (ws?.ttss || []).find(t => t.provider === 'cartesia');
      if (!entry?.api_key) {
        return res.status(200).json({ success: true, data: { voices: [] } });
      }
      let key = providerConfigController._decryptApiKey(entry.api_key);
      if (key && typeof key === 'object') key = key.key || key.api_key || key.value || null;
      if (!key || typeof key !== 'string') {
        return res.status(200).json({ success: true, data: { voices: [] } });
      }
      const headers = {
        Authorization: `Bearer ${key}`,
        'X-API-Key': key,
        'Cartesia-Version': '2026-08-14',
      };
      // One list call with expand[]=preview_file_url returns each voice's
      // free sample flag. Paginated (10/page) — follow the cursor to 60.
      // Filter server-side (?language=te): unfiltered pages are mostly
      // English, so client-side filtering alone would erase every language
      // with no voices on the first pages (e.g. Telugu had zero in 60).
      const lang2 = String(req.query.language || '').split('-')[0].toLowerCase();
      const seenIds = new Set();
      const all = [];
      let cursor = null;
      for (let page = 0; page < 6 && all.length < 60; page++) {
        const url = new URL('https://api.cartesia.ai/voices');
        url.searchParams.append('expand[]', 'preview_file_url');
        if (lang2) url.searchParams.append('language', lang2);
        if (cursor) url.searchParams.append('starting_after', cursor);
        const resp = await fetch(url, { headers });
        if (!resp.ok) {
          return res.status(200).json({ success: true, data: { voices: [] } });
        }
        const body = await resp.json();
        const items = Array.isArray(body) ? body : (body?.data || body?.voices || []);
        for (const v of items) {
          const id = String(v.id || v.embedding || '');
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);
          all.push(v);
        }
        cursor = Array.isArray(body) ? null : (body?.next_page || null);
        if (!cursor || !body?.has_more) break;
      }
      const norm = (v) => ({
        id: String(v.id || v.embedding || ''),
        name: String(v.name || ''),
        language: String(v.language || (v.languages || []).join(',') || ''),
        has_preview: !!v.preview_file_url,
      });
      const lang = String(req.query.language || '').toLowerCase();
      const pinned = String(req.query.include || '').split(',').map(s => s.trim()).filter(Boolean);
      const out = [];
      const seen = new Set();
      for (const v of all.map(norm)) {
        if (!v.id || seen.has(v.id)) continue;
        const matchLang = !lang || v.language.toLowerCase().split(/[,/]/).some(l => l.trim().startsWith(lang.slice(0, 2)));
        if (matchLang || pinned.includes(v.id)) {
          seen.add(v.id);
          out.push(v);
          if (out.length >= 60) break;
        }
      }
      // Pinned ids not found in the live list (custom/cloned voices) are
      // still returned so the current selection never vanishes.
      for (const id of pinned) {
        if (!seen.has(id)) out.unshift({ id, name: '', language: '', has_preview: false });
      }
      return res.status(200).json({ success: true, data: { voices: out } });
    } catch (error) {
      return res.status(200).json({ success: true, data: { voices: [] } });
    }
  },

  // Voice sample clip, proxied with the workspace key. Tries Cartesia's
  // free preview_file_url first (zero credits); most voices return null
  // there, so it falls back to synthesizing a ~3s sample via /tts/bytes.
  // 404 JSON with a reason when nothing playable so callers show a real
  // message instead of silent failure.
  getTTSVoicePreview: async (req, res, next) => {
    try {
      const voiceId = String(req.query.voice_id || '').trim();
      if (!voiceId) return res.status(400).json({ success: false, reason: 'missing-voice' });
      const WORKSPACE_CONFIG_ID = '6a8ea67d0e7837d26e3742e3';
      // Sarvam has no free preview clips: synthesize ~2s on the workspace
      // key (fractions of a paise). Voice must be a v4 persona id.
      if (String(req.query.provider || '').toLowerCase() === 'sarvam') {
        const { SARVAM_V4_VOICES } = await import('../utils/sarvamVoiceCatalog.js');
        const known = Object.values(SARVAM_V4_VOICES).flat().includes(voiceId);
        if (!known) return res.status(404).json({ success: false, reason: 'unknown-voice' });
        const ownS = await Config.findOne({ owner: req.user._id }).lean();
        const wsS = await Config.findById(WORKSPACE_CONFIG_ID).lean();
        const sEntry = (ownS?.ttss || []).find(t => t.provider === 'sarvam')
          || (wsS?.ttss || []).find(t => t.provider === 'sarvam');
        if (!sEntry?.api_key) return res.status(404).json({ success: false, reason: 'no-key' });
        let sKey = providerConfigController._decryptApiKey(sEntry.api_key);
        if (sKey && typeof sKey === 'object') sKey = sKey.key || sKey.api_key || sKey.value || null;
        if (!sKey || typeof sKey !== 'string') return res.status(404).json({ success: false, reason: 'bad-key' });
        const lang = String(req.query.language || 'te-IN');
        const synth = await fetch('https://api.sarvam.ai/text-to-speech', {
          method: 'POST',
          headers: { 'api-subscription-key': sKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: 'హాయ్ అండి, నేను మీ అసిస్టెంట్ని.',
            language_code: lang,
            model: 'bulbul:v4-flash',
            speaker: voiceId,
            output_audio_codec: 'mp3',
          }),
        });
        if (!synth.ok) return res.status(404).json({ success: false, reason: 'sarvam-error' });
        const payload = await synth.json().catch(() => null);
        const b64 = payload?.audios?.[0];
        if (!b64) return res.status(404).json({ success: false, reason: 'sarvam-error' });
        const buf = Buffer.from(b64, 'base64');
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).send(buf);
      }
      const own = await Config.findOne({ owner: req.user._id }).lean();
      const ws = await Config.findById(WORKSPACE_CONFIG_ID).lean();
      const entry = (own?.ttss || []).find(t => t.provider === 'cartesia')
        || (ws?.ttss || []).find(t => t.provider === 'cartesia');
      if (!entry?.api_key) return res.status(404).json({ success: false, reason: 'no-key' });
      let key = providerConfigController._decryptApiKey(entry.api_key);
      if (key && typeof key === 'object') key = key.key || key.api_key || key.value || null;
      if (!key || typeof key !== 'string') return res.status(404).json({ success: false, reason: 'bad-key' });
      // Cartesia docs use `Authorization: Bearer <key>`; older integrations
      // used `X-API-Key`. Send both so every Cartesia call auths either way.
      const headers = { Authorization: `Bearer ${key}`, 'X-API-Key': key, 'Cartesia-Version': '2024-11-13' };
      const meta = await fetch(`https://api.cartesia.ai/voices/${encodeURIComponent(voiceId)}?expand[]=preview_file_url`, { headers });
      if (!meta.ok) return res.status(404).json({ success: false, reason: 'cartesia-error' });
      const previewUrl = (await meta.json())?.preview_file_url;
      if (previewUrl) {
        const audio = await fetch(previewUrl, { headers: { Authorization: `Bearer ${key}`, 'X-API-Key': key } });
        if (audio.ok) {
          const buf = Buffer.from(await audio.arrayBuffer());
          if (buf.length) {
            res.setHeader('Content-Type', audio.headers.get('content-type') || 'audio/mpeg');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.status(200).send(buf);
          }
        }
      }
      // No free clip: synthesize a short sample. `language` comes as te-IN.
      const lang = String(req.query.language || '').split('-')[0].toLowerCase() || 'en';
      const tts = await fetch('https://api.cartesia.ai/tts/bytes', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model_id: 'sonic-3.5',
          transcript: 'Namaste! This is a sample of this voice.',
          voice: { mode: 'id', id: voiceId },
          language: lang,
          output_format: { container: 'mp3', encoding: 'mp3', sample_rate: 44100 },
        }),
      });
      if (!tts.ok) {
        if (tts.status === 402) return res.status(404).json({ success: false, reason: 'credits-exhausted' });
        return res.status(404).json({ success: false, reason: 'tts-error' });
      }
      const buf = Buffer.from(await tts.arrayBuffer());
      if (!buf.length) return res.status(404).json({ success: false, reason: 'empty-audio' });
      res.setHeader('Content-Type', tts.headers.get('content-type') || 'audio/mpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).send(buf);
    } catch (error) {
      return res.status(404).json({ success: false, reason: 'preview-failed' });
    }
  },

  getAllLLMProviders: async (req, res) => {
    try {
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const decryptedLLMs = config.llms.map(llm => ({
        ...llm.toObject(),
        api_key: providerConfigController._decryptApiKey(llm.api_key)
      }));
      
      res.status(200).json({
        success: true,
        message: 'LLM providers retrieved successfully',
        data: {
          llms: decryptedLLMs,
          count: decryptedLLMs.length
        }
      });
    } catch (error) {
      console.error('Error fetching LLM providers:', error);
      res.status(500).json({ 
        success: false,
        message: 'Failed to fetch LLM providers', 
        data: null
      });
    }
  },
  
  getLLMProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const llm = config.llms.find(llm => llm.provider === provider);
      
      if (!llm) {
        return res.status(404).json({ 
          success: false,
          message: `LLM provider '${provider}' not found`,
          data: null
        });
      }
      
      const decryptedLLM = {
        ...llm.toObject(),
        api_key: providerConfigController._decryptApiKey(llm.api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'LLM provider retrieved successfully',
        data: decryptedLLM
      });
    } catch (error) {
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },

  createLLMProvider: async (req, res) => {
    try {
      const { provider, api_key } = req.body;
      
      if (!provider || !api_key) {
        return res.status(400).json({
          success: false,
          message: 'Provider and api_key are required',
          data: null
        });
      }
      
      const encryptedApiKey = providerConfigController._encryptApiKey(api_key);
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({ 
          owner: req.user._id, 
          llms: [], 
          stts: [],
          ttss: [],
          realtimeapis: []
        });
      }
      
      const existingLLMIndex = config.llms.findIndex(llm => llm.provider === provider);
      
      const llmConfig = {
        provider,
        api_key: encryptedApiKey
      };

      let statusCode;
      let message;
      
      if (existingLLMIndex !== -1) {
        config.llms[existingLLMIndex] = llmConfig;
        statusCode = 200;
        message = `LLM provider '${provider}' updated successfully`;
      } else {
        config.llms.push(llmConfig);
        statusCode = 201;
        message = `LLM provider '${provider}' created successfully`;
      }
      
      await config.save();
      
      const targetLLM = existingLLMIndex !== -1 ? 
        config.llms[existingLLMIndex] : 
        config.llms[config.llms.length - 1];
      
      const responseData = {
        ...targetLLM.toObject(),
        api_key: api_key
      };
        
      res.status(statusCode).json({
        message,
        success: true,
        data: responseData
      });
    } catch (error) {
      console.error('Error creating/updating LLM provider:', error);
      res.status(500).json({ 
        message: 'Server error',
        success: false, 
        data: null
      });
    }
  },
  
  updateLLMProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      const { api_key } = req.body;
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
        
        return res.status(404).json({ 
          success: false,
          message: `LLM provider '${provider}' not found`,
          data: null
        });
      }
      
      const llmIndex = config.llms.findIndex(llm => llm.provider === provider);
      
      if (llmIndex === -1) {
        return res.status(404).json({ 
          success: false,
          message: `LLM provider '${provider}' not found`,
          data: null
        });
      }
      
      if (api_key !== undefined) {
        config.llms[llmIndex].api_key = providerConfigController._encryptApiKey(api_key);
      }
      
      await config.save();
      
      const responseData = {
        ...config.llms[llmIndex].toObject(),
        api_key: api_key || providerConfigController._decryptApiKey(config.llms[llmIndex].api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'LLM provider updated successfully',
        data: responseData
      });
    } catch (err) {
      console.error('Error updating LLM provider:', err);
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },
  
  deleteLLMProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        return res.status(404).json({ 
          success: false,
          message: 'Provider configuration not found for this user',
          data: null
        });
      }
      
      const llmIndex = config.llms.findIndex(llm => llm.provider === provider);
      
      if (llmIndex === -1) {
        return res.status(404).json({ 
          success: false,
          message: `LLM provider '${provider}' not found`,
          data: null
        });
      }
      
      config.llms.splice(llmIndex, 1);
      
      await config.save();
      res.status(200).json({ 
        success: true,
        message: `LLM provider '${provider}' deleted successfully`,
        data: {
          remainingCount: config.llms.length
        }
      });
    } catch (error) {
      console.error('Error deleting LLM provider:', error);
      res.status(500).json({ 
        success: false,
        message: 'Something went wrong', 
        data: null
      });
    }
  },
  
  getAllSTTProviders: async (req, res) => {
    try {
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const decryptedSTTs = config.stts.map(stt => ({
        ...stt.toObject(),
        api_key: providerConfigController._decryptApiKey(stt.api_key)
      }));
      
      res.status(200).json({
        success: true,
        message: 'STT providers retrieved successfully',
        data: {
          stts: decryptedSTTs,
          count: decryptedSTTs.length
        }
      });
    } catch (err) {
      console.error('Error fetching STT providers:', err);
      res.status(500).json({ 
        success: false,
        message: 'Something went wrong', 
        data: null
      });
    }
  },
  
  getSTTProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const stt = config.stts.find(stt => stt.provider === provider);
      
      if (!stt) {
        return res.status(404).json({ 
          success: false,
          message: `STT provider '${provider}' not found`,
          data: null
        });
      }
      
      const decryptedSTT = {
        ...stt.toObject(),
        api_key: providerConfigController._decryptApiKey(stt.api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'STT provider retrieved successfully',
        data: decryptedSTT
      });
    } catch (error) {
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },

  createSTTProvider: async (req, res) => {
    try {
      const { provider, api_key } = req.body;
      
      if (!provider || !api_key) {
        return res.status(400).json({
          message: 'Provider and api_key are required',
          success: false,
          data: null
        });
      }
      
      const encryptedApiKey = providerConfigController._encryptApiKey(api_key);
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({ 
          owner: req.user._id, 
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
      }
      
      const existingSTTIndex = config.stts.findIndex(stt => stt.provider === provider);
      
      const sttConfig = {
        provider,
        api_key: encryptedApiKey
      };

      let statusCode;
      let message;
      
      if (existingSTTIndex !== -1) {
        config.stts[existingSTTIndex] = sttConfig;
        statusCode = 200;
        message = `STT provider '${provider}' updated successfully`;
      } else {
        config.stts.push(sttConfig);
        statusCode = 201;
        message = `STT provider '${provider}' created successfully`;
      }
      
      await config.save();
      
      const targetSTT = existingSTTIndex !== -1 ? 
        config.stts[existingSTTIndex] : 
        config.stts[config.stts.length - 1];
      
      const responseData = {
        ...targetSTT.toObject(),
        api_key: api_key
      };
        
      res.status(statusCode).json({
        message,
        success: true,
        data: responseData
      });
    } catch (err) {
      console.error('Error creating/updating STT provider:', err);
      res.status(500).json({ 
        success: false,
        message: 'Internal error', 
        data: null
      });
    }
  },
  
  updateSTTProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      const { api_key } = req.body;
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
        
        return res.status(404).json({ 
          success: false,
          message: `STT provider '${provider}' not found`,
          data: null
        });
      }
      
      const sttIndex = config.stts.findIndex(stt => stt.provider === provider);
      
      if (sttIndex === -1) {
        return res.status(404).json({ 
          success: false,
          message: `STT provider '${provider}' not found`,
          data: null
        });
      }
      
      if (api_key !== undefined) {
        config.stts[sttIndex].api_key = providerConfigController._encryptApiKey(api_key);
      }
      
      await config.save();
      
      const responseData = {
        ...config.stts[sttIndex].toObject(),
        api_key: api_key || providerConfigController._decryptApiKey(config.stts[sttIndex].api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'STT provider updated successfully',
        data: responseData
      });
    } catch (error) {
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },
  
  deleteSTTProvider: async (req, res, next) => {
    try {
      const { provider } = req.params;
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        return res.status(404).json({ 
          success: false,
          message: 'Provider configuration not found for this user',
          data: null
        });
      }
      
      const sttIndex = config.stts.findIndex(stt => stt.provider === provider);
      
      if (sttIndex === -1) {
        return res.status(404).json({ 
          success: false,
          message: `STT provider '${provider}' not found`,
          data: null
        });
      }
      
      config.stts.splice(sttIndex, 1);
      
      await config.save();
      res.status(200).json({ 
        success: true,
        message: `STT provider '${provider}' deleted successfully`,
        data: {
          remainingCount: config.stts.length
        }
      });
    } catch (error) {
      next(error);
    }
  },

  getAllTTSProviders: async (req, res) => {
    try {
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const decryptedTTSs = config.ttss.map(tts => ({
        ...tts.toObject(),
        api_key: providerConfigController._decryptApiKey(tts.api_key)
      }));
      
      res.status(200).json({
        success: true,
        message: 'TTS providers retrieved successfully',
        data: {
          ttss: decryptedTTSs,
          count: decryptedTTSs.length
        }
      });
    } catch (error) {
      console.error('Error fetching TTS providers:', error);
      res.status(500).json({ 
        success: false,
        message: 'Server error'
      });
    }
  },
  
  getTTSProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const tts = config.ttss.find(tts => tts.provider === provider);
      
      if (!tts) {
        return res.status(404).json({ 
          success: false,
          message: `TTS provider '${provider}' not found`,
          data: null
        });
      }
      
      const decryptedTTS = {
        ...tts.toObject(),
        api_key: providerConfigController._decryptApiKey(tts.api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'TTS provider retrieved successfully',
        data: decryptedTTS
      });
    } catch (error) {
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },

 createTTSProvider: async (req, res, next) => {
  try {
    const { provider, api_key } = req.body;
    
    if (!provider || !api_key) {
      return res.status(400).json({
        message: 'Provider and api_key are required',
        success: false,
        data: null
      });
    }
    
    const encryptedApiKey = providerConfigController._encryptApiKey(api_key);
    
    let config = await Config.findOne({ owner: req.user._id });
    
    if (!config) {
      config = new Config({ 
        owner: req.user._id, 
        llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
    }
    
    const existingTTSIndex = config.ttss.findIndex(tts => tts.provider === provider);
    
    const ttsConfig = {
      provider,
      api_key: encryptedApiKey
    };

    let statusCode;
    let message;
    
    if (existingTTSIndex !== -1) {
      config.ttss[existingTTSIndex] = ttsConfig;
      statusCode = 200;
      message = `TTS provider '${provider}' updated successfully`;
    } else {
      config.ttss.push(ttsConfig);
      statusCode = 201;
      message = `TTS provider '${provider}' created successfully`;
    }
    
    await config.save();
    
    const targetTTS = existingTTSIndex !== -1 ? 
      config.ttss[existingTTSIndex] : 
      config.ttss[config.ttss.length - 1];
    
    const responseData = {
      ...targetTTS.toObject(),
      api_key: api_key
    };
      
    res.status(statusCode).json({
      message,
      success: true,
      data: responseData
    });
  } catch (error) {
    next(error);
  }
},

updateTTSProvider: async (req, res) => {
  try {
    const { provider } = req.params;
    const { api_key } = req.body;
    
    let config = await Config.findOne({ owner: req.user._id });
    
    if (!config) {
      config = new Config({
        owner: req.user._id,
        llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
      await config.save();
      
      return res.status(404).json({ 
        success: false,
        message: `TTS provider '${provider}' not found`,
        data: null
      });
    }
    
    const ttsIndex = config.ttss.findIndex(tts => tts.provider === provider);
    
    if (ttsIndex === -1) {
      return res.status(404).json({ 
        success: false,
        message: `TTS provider '${provider}' not found`,
        data: null
      });
    }
    
    if (api_key !== undefined) {
      config.ttss[ttsIndex].api_key = providerConfigController._encryptApiKey(api_key);
    }
    
    await config.save();
    
    const responseData = {
      ...config.ttss[ttsIndex].toObject(),
      api_key: api_key || providerConfigController._decryptApiKey(config.ttss[ttsIndex].api_key)
    };
    
    res.status(200).json({
      success: true,
      message: 'TTS provider updated successfully',
      data: responseData
    });
  } catch (error) {
    console.error('Error updating TTS provider:', error);
    res.status(500).json({ 
      success: false,
      message: 'Internal error', 
      data: null
    });
  }
},

deleteTTSProvider: async (req, res) => {
  try {
    const { provider } = req.params;
    
    let config = await Config.findOne({ owner: req.user._id });
    
    if (!config) {
      return res.status(404).json({ 
        success: false,
        message: 'Provider configuration not found for this user',
        data: null
      });
    }
    
    const ttsIndex = config.ttss.findIndex(tts => tts.provider === provider);
    
    if (ttsIndex === -1) {
      return res.status(404).json({ 
        success: false,
        message: `TTS provider '${provider}' not found`,
        data: null
      });
    }
    
    config.ttss.splice(ttsIndex, 1);
    
    await config.save();
    res.status(200).json({ 
      success: true,
      message: `TTS provider '${provider}' deleted successfully`,
      data: {
        remainingCount: config.ttss.length
      }
    });
  } catch (err) {
    console.error('Error deleting TTS provider:', err);
    res.status(500).json({ 
      success: false,
      message: 'Server error', 
      data: null
    });
  }
},

  getAvailableRealtimeAPIProviders: async (req, res, next) => {
    try {
      const realtimeProviders = await RealtimeAPI.find({});
      
      res.status(200).json({
        success: true,
        message: 'Available Realtime API providers retrieved successfully',
        data: {
          providers: realtimeProviders,
          count: realtimeProviders.length
        }
      });
    } catch (error) {
      next(error);
    }
  },
  
  getAllRealtimeAPIProviders: async (req, res) => {
    try {
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const decryptedRealtimeAPIs = config.realtimeapis.map(api => ({
        ...api.toObject(),
        api_key: providerConfigController._decryptApiKey(api.api_key)
      }));
      
      res.status(200).json({
        success: true,
        message: 'Realtime API providers retrieved successfully',
        data: {
          realtimeapis: decryptedRealtimeAPIs,
          count: decryptedRealtimeAPIs.length
        }
      });
    } catch (error) {
      console.error('Error fetching Realtime API providers:', error);
      res.status(500).json({ 
        success: false,
        message: 'Failed to load providers'
      });
    }
  },
  
  getRealtimeAPIProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
      }
      
      const realtimeapi = config.realtimeapis.find(api => api.provider === provider);
      
      if (!realtimeapi) {
        return res.status(404).json({ 
          success: false,
          message: `Realtime API provider '${provider}' not found`,
          data: null
        });
      }
      
      const decryptedRealtimeAPI = {
        ...realtimeapi.toObject(),
        api_key: providerConfigController._decryptApiKey(realtimeapi.api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'Realtime API provider retrieved successfully',
        data: decryptedRealtimeAPI
      });
    } catch (error) {
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },

  createRealtimeAPIProvider: async (req, res) => {
    try {
      const { provider, api_key, language } = req.body;
      
      if (!provider || !api_key) {
        return res.status(400).json({
          message: 'Provider and api_key are required',
          success: false,
          data: null
        });
      }
      
      const validProvider = await RealtimeAPI.findOne({ provider: provider.toLowerCase() });
      if (!validProvider) {
        return res.status(400).json({
          success: false,
          message: `Invalid provider '${provider}'. Please use a supported provider.`,
          data: null
        });
      }
      
      const encryptedApiKey = providerConfigController._encryptApiKey(api_key);
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({ 
          owner: req.user._id, 
          llms: [], 
          stts: [],
          ttss: [],
          realtimeapis: []
        });
      }
      
      const existingRealtimeAPIIndex = config.realtimeapis.findIndex(api => api.provider === provider);
      
      const realtimeapiConfig = {
        provider,
        api_key: encryptedApiKey,
        language: language || ''
      };

      let statusCode;
      let message;
      
      if (existingRealtimeAPIIndex !== -1) {
        config.realtimeapis[existingRealtimeAPIIndex] = realtimeapiConfig;
        statusCode = 200;
        message = `Realtime API provider '${provider}' updated successfully`;
      } else {
        config.realtimeapis.push(realtimeapiConfig);
        statusCode = 201;
        message = `Realtime API provider '${provider}' created successfully`;
      }
      
      await config.save();
      
      const targetRealtimeAPI = existingRealtimeAPIIndex !== -1 ? 
        config.realtimeapis[existingRealtimeAPIIndex] : 
        config.realtimeapis[config.realtimeapis.length - 1];
      
      const responseData = {
        ...targetRealtimeAPI.toObject(),
        api_key: api_key
      };
        
      res.status(statusCode).json({
        message,
        success: true,
        data: responseData
      });
    } catch (error) {
      console.error('Error creating/updating Realtime API provider:', error);
      res.status(500).json({ 
        success: false,
        message: 'Something went wrong', 
        data: null
      });
    }
  },
  
  updateRealtimeAPIProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      const { api_key, language } = req.body;
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        config = new Config({
          owner: req.user._id,
          llms: [],
          stts: [],
          ttss: [],
          realtimeapis: []
        });
        await config.save();
        
        return res.status(404).json({ 
          success: false,
          message: `Realtime API provider '${provider}' not found`,
          data: null
        });
      }
      
      const realtimeapiIndex = config.realtimeapis.findIndex(api => api.provider === provider);
      
      if (realtimeapiIndex === -1) {
        return res.status(404).json({ 
          success: false,
          message: `Realtime API provider '${provider}' not found`,
          data: null
        });
      }
      
      if (api_key !== undefined) {
        config.realtimeapis[realtimeapiIndex].api_key = providerConfigController._encryptApiKey(api_key);
      }
      if (language !== undefined) {
        config.realtimeapis[realtimeapiIndex].language = language;
      }
      
      await config.save();
      
      const responseData = {
        ...config.realtimeapis[realtimeapiIndex].toObject(),
        api_key: api_key || providerConfigController._decryptApiKey(config.realtimeapis[realtimeapiIndex].api_key)
      };
      
      res.status(200).json({
        success: true,
        message: 'Realtime API provider updated successfully',
        data: responseData
      });
    } catch (err) {
      console.error('Error updating Realtime API provider:', err);
      res.status(500).json({ 
        success: false,
        message: 'Server error', 
        data: null
      });
    }
  },
  
  deleteRealtimeAPIProvider: async (req, res) => {
    try {
      const { provider } = req.params;
      
      let config = await Config.findOne({ owner: req.user._id });
      
      if (!config) {
        return res.status(404).json({ 
          success: false,
          message: 'Provider configuration not found for this user',
          data: null
        });
      }
      
      const realtimeapiIndex = config.realtimeapis.findIndex(api => api.provider === provider);
      
      if (realtimeapiIndex === -1) {
        return res.status(404).json({ 
          success: false,
          message: `Realtime API provider '${provider}' not found`,
          data: null
        });
      }
      
      config.realtimeapis.splice(realtimeapiIndex, 1);
      
      await config.save();
      res.status(200).json({ 
        success: true,
        message: `Realtime API provider '${provider}' deleted successfully`,
        data: {
          remainingCount: config.realtimeapis.length
        }
      });
    } catch (error) {
      console.error('Error deleting Realtime API provider:', error);
      res.status(500).json({ 
        success: false,
        message: 'Something went wrong'
      });
    }
  },

  _decryptConfigData: (config) => {
    const decryptedConfig = {
      ...config.toObject(),
      llms: config.llms.map(llm => ({
        ...llm,
        api_key: providerConfigController._decryptApiKey(llm.api_key)
      })),
      stts: config.stts.map(stt => ({
        ...stt,
        api_key: providerConfigController._decryptApiKey(stt.api_key)
      })),
      ttss: config.ttss.map(tts => ({
        ...tts,
        api_key: providerConfigController._decryptApiKey(tts.api_key)
      })),
      realtimeapis: config.realtimeapis.map(api => ({
        ...api,
        api_key: providerConfigController._decryptApiKey(api.api_key)
      }))
    };
    return decryptedConfig;
  }
}
export default providerConfigController
