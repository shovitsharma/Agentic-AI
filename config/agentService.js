import axios from 'axios';

/**
 * Base URL of the python agent service.
 *
 * The codebase historically used two names for the same thing —
 * AGENT_SERVER_URL (flow, sip, inbound, vector-store) and AGENT_SERVICE_URL
 * (telephony, batch, voices) — and only one was ever set, so half the callers
 * silently fell back to localhost while the other half interpolated
 * "undefined" into the URL. Accept either, preferring the one that is set.
 */
export const agentServiceUrl = () => {
    const url = process.env.AGENT_SERVICE_URL || process.env.AGENT_SERVER_URL || 'http://localhost:8000';
    return String(url).replace(/\/$/, '');
};

// Only Python-service requests receive the shared service credential. Axios
// also calls external providers in this process, so never set a global header.
axios.interceptors.request.use((config) => {
    const token = process.env.SERVICE_TOKEN;
    if (!token || !config.url) return config;
    try {
        const target = new URL(config.url, config.baseURL);
        const service = new URL(agentServiceUrl());
        if (target.origin === service.origin && (target.pathname === service.pathname || target.pathname.startsWith(`${service.pathname.replace(/\/$/, '')}/`))) {
            config.headers.set('x-service-token', token);
        }
    } catch { /* Axios will report an invalid URL as usual. */ }
    return config;
});

export default agentServiceUrl;
