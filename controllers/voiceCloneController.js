import axios from "axios";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import Config from "../models/ProviderConfig.js";
import { agentServiceUrl } from '../config/agentService.js';

const svcUrl = () => agentServiceUrl();

/**
 * The user's Cartesia key stays AES-encrypted end to end: node stores it,
 * python decrypts it with the shared secret. Never decrypt it here.
 */
const getEncryptedCartesiaKey = async (userId) => {
    const config = await Config.findOne({ owner: userId });
    const tts = config?.ttss?.find(t => t.provider === 'cartesia');
    return tts?.api_key || null;
};

const cloneVoice = ErrorWrapper(async (req, res) => {
    if (!req.file) throw new ErrorHandler(400, 'An audio clip is required');

    const { name, description, language } = req.body;
    if (!name) throw new ErrorHandler(400, 'A voice name is required');

    const encryptedKey = await getEncryptedCartesiaKey(req.user._id);

    const form = new FormData();
    form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname);
    form.append('name', name);
    form.append('language', language || 'en');
    form.append('owner', String(req.user._id));
    if (description) form.append('description', description);
    if (encryptedKey) form.append('api_key', encryptedKey);

    const resp = await axios.post(`${svcUrl()}/v1/voices/clone`, form, {
        timeout: 180000,
        maxBodyLength: Infinity,
        validateStatus: false
    });

    if (resp.status !== 200 && resp.status !== 201) {
        throw new ErrorHandler(resp.status, resp.data?.detail || resp.data?.message || 'Voice cloning failed');
    }

    res.json({ success: true, message: 'Voice cloned successfully', data: resp.data });
});

const listVoices = ErrorWrapper(async (req, res) => {
    const encryptedKey = await getEncryptedCartesiaKey(req.user._id);

    const resp = await axios.get(`${svcUrl()}/v1/voices/list`, {
        params: {
            provider: req.query.provider || 'cartesia',
            owner: String(req.user._id),
            include_prebuilt: req.query.include_prebuilt !== 'false',
            ...(encryptedKey ? { api_key: encryptedKey } : {})
        },
        timeout: 30000,
        validateStatus: false
    });

    if (resp.status !== 200) {
        throw new ErrorHandler(resp.status, resp.data?.detail || 'Failed to list voices');
    }

    res.json({ success: true, data: resp.data });
});

const deleteVoice = ErrorWrapper(async (req, res) => {
    const encryptedKey = await getEncryptedCartesiaKey(req.user._id);

    const resp = await axios.delete(`${svcUrl()}/v1/voices/${req.params.voiceId}`, {
        params: encryptedKey ? { api_key: encryptedKey } : {},
        timeout: 30000,
        validateStatus: false
    });

    if (resp.status !== 200) {
        throw new ErrorHandler(resp.status, resp.data?.detail || 'Failed to delete voice');
    }

    res.json({ success: true, message: 'Voice deleted', data: resp.data });
});

/**
 * Service-token variants: the owner is supplied explicitly (crm_server has no
 * user JWT) and everything else matches the user-facing handlers above.
 */
const cloneVoiceInternal = ErrorWrapper(async (req, res) => {
    if (!req.file) throw new ErrorHandler(400, 'An audio clip is required');

    const { name, description, language, owner } = req.body;
    if (!name) throw new ErrorHandler(400, 'A voice name is required');

    const encryptedKey = owner ? await getEncryptedCartesiaKey(owner) : null;

    const form = new FormData();
    form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname);
    form.append('name', name);
    form.append('language', language || 'en');
    if (owner) form.append('owner', String(owner));
    if (description) form.append('description', description);
    if (encryptedKey) form.append('api_key', encryptedKey);

    const resp = await axios.post(`${svcUrl()}/v1/voices/clone`, form, {
        timeout: 180000,
        maxBodyLength: Infinity,
        validateStatus: false
    });

    if (resp.status !== 200 && resp.status !== 201) {
        throw new ErrorHandler(resp.status, resp.data?.detail || resp.data?.message || 'Voice cloning failed');
    }

    res.json({ success: true, message: 'Voice cloned successfully', data: resp.data });
});

const listVoicesInternal = ErrorWrapper(async (req, res) => {
    const { owner } = req.query;
    const encryptedKey = owner ? await getEncryptedCartesiaKey(owner) : null;

    const resp = await axios.get(`${svcUrl()}/v1/voices/list`, {
        params: {
            provider: req.query.provider || 'cartesia',
            ...(owner ? { owner: String(owner) } : {}),
            include_prebuilt: req.query.include_prebuilt !== 'false',
            ...(encryptedKey ? { api_key: encryptedKey } : {})
        },
        timeout: 30000,
        validateStatus: false
    });

    if (resp.status !== 200) {
        throw new ErrorHandler(resp.status, resp.data?.detail || 'Failed to list voices');
    }

    res.json({ success: true, data: resp.data });
});

export { cloneVoice, listVoices, deleteVoice, cloneVoiceInternal, listVoicesInternal };
