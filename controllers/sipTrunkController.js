import axios from "axios";
import crypto from "crypto";
import User from "../models/User.js";
import SipTrunk from "../models/SipTrunk.js";
import { agentServiceUrl } from '../config/agentService.js';

const DEFAULT_PLIVO_TRUNK_NAME = process.env.DEFAULT_SIP_TRUNK_NAME || 'plivo-outbound';

// LiveKit + Plivo expect E.164 DIDs ("911203134146" -> "+911203134146").
const normalizeNumbers = (numbers) =>
    (Array.isArray(numbers) ? numbers : []).map((n) => {
        const digits = String(n || '').replace(/\D/g, '');
        return digits ? `+${digits}` : '';
    }).filter(Boolean);

// Strip any scheme/leading slashes so LiveKit gets a bare host[:port] address.
const normalizeSbcUrl = (url) =>
    String(url || '').replace(/^sips?:\/\//i, '').replace(/^\/\//, '').trim().replace(/\/+$/, '');

const plivoCredentials = () => {
    const authId = process.env.PLIVO_AUTH_ID;
    const authToken = process.env.PLIVO_AUTH_TOKEN;
    if (!authId || !authToken) {
        throw new Error('PLIVO_AUTH_ID and PLIVO_AUTH_TOKEN are required');
    }
    return { authId, authToken };
};

const plivoRequest = async (method, path, data) => {
    const { authId, authToken } = plivoCredentials();
    const base = (process.env.PLIVO_API_BASE || `https://api.plivo.com/v1/Account/${authId}/Zentrunk`).replace(/\/+$/, '');
    const resp = await axios({
        method,
        url: `${base}${path}`,
        data,
        auth: { username: authId, password: authToken },
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });
    return resp.data || {};
};

// Plivo credential rules: username 5-20 alphanumeric; password 5-20 chars
// including at least one special character.
const generatePlivoUsername = () => `plivo${crypto.randomBytes(4).toString('hex')}`;
const generatePlivoPassword = () => {
    const body = crypto.randomBytes(6).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'PlivoSip';
    return `${body}a1!`;
};

/**
 * Resolve the platform Plivo outbound trunk. Prefer env values so normal
 * operation makes no Plivo API calls; create credentials/trunk only when the
 * admin has not configured them yet.
 */
async function resolvePlivoEndpoint({ trunkId, trunkDomain, username, password, name, owner }) {
    let address = normalizeSbcUrl(trunkDomain || process.env.PLIVO_TRUNK_DOMAIN || '');
    let trunk = String(trunkId || process.env.PLIVO_TRUNK_ID || '').trim();
    let auth_username = username || process.env.PLIVO_SIP_USERNAME || '';
    let auth_password = password || process.env.PLIVO_SIP_PASSWORD || '';

    if (address && auth_username && auth_password) {
        return { address, auth_username, auth_password, plivo_trunk_id: trunk };
    }

    if (!auth_username || !auth_password) {
        // One Plivo trunk has exactly one credential. Never rotate it silently:
        // that would break every other workspace's LiveKit trunk.
        const configured = await SipTrunk.exists({
            provider: { $regex: /^plivo$/i },
            auth_username: { $exists: true, $ne: '' },
            owner: { $ne: owner },
        });
        if (configured) {
            throw new Error('The platform Plivo credential is already in use. Set PLIVO_SIP_USERNAME and PLIVO_SIP_PASSWORD in the server environment before provisioning another workspace.');
        }
        auth_username = auth_username || generatePlivoUsername();
        auth_password = auth_password || generatePlivoPassword();

        const credential = await plivoRequest('post', '/Credential/', {
            name: `${name || DEFAULT_PLIVO_TRUNK_NAME}-credential`,
            username: auth_username,
            password: auth_password,
        });
        const credential_uuid = credential.credential_uuid;
        if (!credential_uuid) throw new Error('Plivo did not return a credential id');

        if (trunk) {
            await plivoRequest('post', `/Trunk/${encodeURIComponent(trunk)}/`, { credential_uuid });
        } else {
            const created = await plivoRequest('post', '/Trunk/', {
                name: name || DEFAULT_PLIVO_TRUNK_NAME,
                trunk_direction: 'outbound',
                credential_uuid,
            });
            trunk = String(created.trunk_id || '');
            if (!trunk) throw new Error('Plivo did not return a trunk id');
        }
    }

    if (!address) {
        if (!trunk) throw new Error('PLIVO_TRUNK_ID or PLIVO_TRUNK_DOMAIN is required');
        const detail = await plivoRequest('get', `/Trunk/${encodeURIComponent(trunk)}/`);
        address = normalizeSbcUrl(detail?.object?.trunk_domain || detail?.trunk_domain || '');
    }
    if (!address) throw new Error('Plivo did not return a trunk domain');

    return { address, auth_username, auth_password, plivo_trunk_id: trunk };
}

export const createSipTrunk = async (req, res) => {
  try {
    const {
      name,
      address,
      numbers,
      auth_username,
      auth_password,
      max_sip_lines,
      provider
    } = req.body;
    if (String(provider || 'plivo').toLowerCase() !== 'plivo') {
      return res.status(400).json({ success: false, message: 'Only Plivo SIP trunks are supported for outbound calls.' });
    }
    const owner = req.user._id.toString();
    const userData = await User.findById(owner);
    const userEmail = userData?.email;

    const pythonUrl = `${agentServiceUrl()}/sip/outbound-trunk`;
    const resp = await axios.post(pythonUrl, {
      name, address: normalizeSbcUrl(address), numbers: normalizeNumbers(numbers), auth_username, auth_password,
      headers: req.body.headers || {},
      user_email: userEmail, max_sip_lines, owner, provider: 'plivo'
    }, { headers: { accept: 'application/json' } });

    res.json({ success: true, data: resp.data });
  } catch (error) {
    console.error('SIP trunk error:', error?.response?.data || error.message);
    res.status(500).json({ success: false, message: 'Failed to create SIP trunk' });
  }
};

export const getSipTrunks = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    let trunks = await SipTrunk.find({ owner: userId, provider: { $regex: /^plivo$/i } });
    if (trunks.length === 0) {
      trunks = await SipTrunk.find({ provider: { $regex: /^plivo$/i } })
        .sort({ createdAt: 1 }).limit(1);
    }
    res.json({ data: trunks });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch', error: error.message });
  }
};

/**
 * Platform-admin Plivo setup. The platform owns the Plivo account; tenants
 * never supply carrier credentials. Each workspace reuses its own LiveKit
 * trunk, with caller IDs limited to the DIDs assigned to that workspace.
 */
export const provisionPlivoTrunk = async (req, res) => {
  try {
    const { numbers, max_sip_lines, name } = req.body;
    const envNumbers = String(process.env.PLIVO_NUMBERS || '')
      .split(/[\s,;]+/).map((n) => n.trim()).filter(Boolean);
    const e164 = normalizeNumbers(Array.isArray(numbers) && numbers.length ? numbers : envNumbers);
    if (e164.length === 0) {
      return res.status(400).json({ success: false, message: 'At least one Plivo number is required (body.numbers or PLIVO_NUMBERS)' });
    }

    const owner = req.user._id.toString();
    const userData = await User.findById(owner);
    const userEmail = userData?.email;

    const resolved = await resolvePlivoEndpoint({
      trunkId: req.body.plivo_trunk_id,
      trunkDomain: req.body.trunk_domain,
      username: req.body.auth_username,
      password: req.body.auth_password,
      name: name || DEFAULT_PLIVO_TRUNK_NAME,
      owner,
    });

    const payload = {
      name: name || DEFAULT_PLIVO_TRUNK_NAME,
      address: resolved.address,
      numbers: e164,
      auth_username: resolved.auth_username,
      auth_password: resolved.auth_password,
      headers: req.body.headers || {},
      user_email: userEmail,
      max_sip_lines: max_sip_lines || 2,
      owner,
      provider: 'plivo',
    };

    const existing = await SipTrunk.findOne({ owner, provider: { $regex: /^plivo$/i } })
      .select('sip_trunk_id')
      .lean();
    const pythonUrl = existing?.sip_trunk_id
      ? `${agentServiceUrl()}/sip/outbound-trunk/update/${encodeURIComponent(existing.sip_trunk_id)}`
      : `${agentServiceUrl()}/sip/outbound-trunk`;

    const resp = await axios.post(pythonUrl, payload, { headers: { accept: 'application/json' } });
    res.json({ success: true, data: resp.data });
  } catch (error) {
    console.error('Plivo provision error:', error?.response?.data || error.message);
    res.status(500).json({ success: false, message: error?.response?.data?.detail || error?.response?.data?.message || error.message || 'Failed to provision Plivo trunk' });
  }
};
