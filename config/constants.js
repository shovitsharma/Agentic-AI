import { getAppEnv } from './env.js';

const boolFromEnv = (value, fallback) => {
    const raw = String(value ?? '').trim().toLowerCase();
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return fallback;
};

export const getCookieOptions = () => {
    // Secure + SameSite=None is required across sites in production, but
    // browsers reject those cookies over plain HTTP. Local and LAN testing
    // run on HTTP, so relax both outside deployed environments. Staging is
    // treated as deployed but can opt out with COOKIE_SECURE=false when it
    // runs behind plain HTTP.
    const appEnv = getAppEnv();
    const deployed = appEnv === 'production' || appEnv === 'staging';
    const secure = boolFromEnv(process.env.COOKIE_SECURE, deployed);
    const sameSite = process.env.COOKIE_SAMESITE || (secure ? 'None' : 'Lax');
    const domain = process.env.COOKIE_DOMAIN
        ?? (appEnv === 'production' ? process.env.PROD_DOMAIN || '' : '');

    return {
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: '/',
        secure,
        sameSite,
        httpOnly: true,
        domain
    };
};
