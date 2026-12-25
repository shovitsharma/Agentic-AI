import axios from 'axios';

const FB_GRAPH_URL = 'https://graph.facebook.com';
const VERSION = process.env.FB_GRAPH_VERSION || 'v24.0';

const graphGet = async (path, params) => {
  const response = await axios.get(`${FB_GRAPH_URL}/${VERSION}${path}`, {
    params,
    timeout: 15000,
    validateStatus: () => true,
  });
  if (response.status < 200 || response.status >= 300 || response.data?.error) {
    throw new Error(response.data?.error?.message || `Facebook request failed: ${path}`);
  }
  return response.data;
};

export const exchangeCodeForToken = async (code, redirectUri) => {
  const data = await graphGet('/oauth/access_token', {
    client_id: process.env.FB_APP_ID,
    client_secret: process.env.FB_APP_SECRET,
    redirect_uri: redirectUri,
    code,
  });
  if (!data.access_token) throw new Error('Facebook did not return an access token');
  return data.access_token;
};

export const exchangeUserToken = async (shortLivedToken) => {
  const data = await graphGet('/oauth/access_token', {
    grant_type: 'fb_exchange_token',
    client_id: process.env.FB_APP_ID,
    client_secret: process.env.FB_APP_SECRET,
    fb_exchange_token: shortLivedToken,
  });
  if (!data.access_token) throw new Error('Facebook did not return a long-lived token');
  return data.access_token;
};

// 3-stage page discovery: /me/accounts, then Business Manager owned_pages,
// then client_pages. Dedupes by page id.
export const getPages = async (userAccessToken) => {
  const allPages = new Map();
  try {
    const res = await graphGet('/me/accounts', {
      access_token: userAccessToken,
      fields: 'id,name,access_token,tasks',
      limit: 100,
    });
    for (const page of res.data || []) allPages.set(String(page.id), page);
  } catch { /* fall through to BM fallbacks */ }

  if (allPages.size === 0) {
    let businesses = [];
    try {
      const res = await graphGet('/me/businesses', {
        access_token: userAccessToken,
        fields: 'id,name',
        limit: 50,
      });
      businesses = res.data || [];
    } catch { /* no businesses visible */ }
    for (const edge of ['owned_pages', 'client_pages']) {
      if (allPages.size > 0) break;
      for (const biz of businesses) {
        try {
          const res = await graphGet(`/${biz.id}/${edge}`, {
            access_token: userAccessToken,
            fields: 'id,name,access_token',
            limit: 100,
          });
          for (const page of res.data || []) allPages.set(String(page.id), page);
        } catch { /* per-business failure is non-fatal */ }
      }
    }
  }
  return Array.from(allPages.values());
};

export const subscribeApp = async (pageId, pageAccessToken) => {
  const response = await axios.post(
    `${FB_GRAPH_URL}/${VERSION}/${pageId}/subscribed_apps`,
    null,
    { params: { access_token: pageAccessToken, subscribed_fields: 'leadgen' }, timeout: 15000, validateStatus: () => true }
  );
  if (!response.data?.success) throw new Error(response.data?.error?.message || 'Facebook refused the webhook subscription');
  return true;
};

export const getLeadGenForms = async (pageId, pageAccessToken) => {
  const forms = [];
  let after = null;
  do {
    const params = { access_token: pageAccessToken, fields: 'id,name,status,leads_count,created_time', limit: 100 };
    if (after) params.after = after;
    const res = await graphGet(`/${pageId}/leadgen_forms`, params);
    forms.push(...(res.data || []));
    after = res.paging?.next ? res.paging?.cursors?.after : null;
  } while (after);
  return forms;
};

export const getAdAccounts = async (userAccessToken) => {
  const accounts = new Map();
  const res = await graphGet('/me/adaccounts', {
    access_token: userAccessToken,
    fields: 'id,name,account_status',
    limit: 100,
  });
  for (const account of res.data || []) accounts.set(String(account.id), account);
  if (accounts.size === 0) {
    let businesses = [];
    try {
      const bizRes = await graphGet('/me/businesses', { access_token: userAccessToken, fields: 'id,name', limit: 50 });
      businesses = bizRes.data || [];
    } catch { /* ignore */ }
    for (const biz of businesses) {
      for (const edge of ['owned_ad_accounts', 'client_ad_accounts']) {
        try {
          const edgeRes = await graphGet(`/${biz.id}/${edge}`, {
            access_token: userAccessToken,
            fields: 'id,name,account_status',
            limit: 100,
          });
          for (const account of edgeRes.data || []) accounts.set(String(account.id), account);
        } catch { /* per-edge failure is non-fatal */ }
      }
    }
  }
  return Array.from(accounts.values());
};

export const getAdsForAccount = async (adAccountId, userAccessToken, pageId) => {
  const id = String(adAccountId || '').startsWith('act_') ? String(adAccountId) : `act_${adAccountId}`;
  const res = await graphGet(`/${id}/ads`, {
    access_token: userAccessToken,
    fields: 'id,name,campaign_id,campaign{id,name},adset_id,status,effective_status,creative{actor_id,effective_object_story_id,object_story_spec{page_id}}',
    filtering: JSON.stringify([{ field: 'effective_status', operator: 'IN', value: ['ACTIVE', 'PAUSED'] }]),
    limit: 100,
  });
  const ads = (res.data || []).map((ad) => ({ ...ad, campaign_name: ad.campaign?.name || '' }));
  // Same leniency as the legacy CRM: an ad with no attributable Page passes;
  // only an explicit other-Page creative is dropped.
  if (pageId) {
    return ads.filter((ad) => {
      const actorId = ad.creative?.actor_id ? String(ad.creative.actor_id) : null;
      const storyId = ad.creative?.effective_object_story_id ? String(ad.creative.effective_object_story_id) : null;
      const specPageId = ad.creative?.object_story_spec?.page_id ? String(ad.creative.object_story_spec.page_id) : null;
      if (!actorId && !storyId && !specPageId) return true;
      return actorId === String(pageId)
        || (storyId && storyId.startsWith(`${pageId}_`))
        || specPageId === String(pageId);
    });
  }
  return ads;
};

// Ad accounts annotated with their Business Manager owner, so the controller
// can narrow to the business that owns the connected Page (legacy behavior).
export const getAdAccountsWithBusiness = async (userAccessToken) => {
  const accounts = new Map();
  for (const account of await getAdAccounts(userAccessToken)) accounts.set(String(account.id), account);
  let businesses = [];
  try {
    const res = await graphGet('/me/businesses', { access_token: userAccessToken, fields: 'id,name', limit: 50 });
    businesses = res.data || [];
  } catch { /* business listing is best-effort */ }
  for (const biz of businesses) {
    for (const edge of ['owned_ad_accounts', 'client_ad_accounts']) {
      try {
        const res = await graphGet(`/${biz.id}/${edge}`, {
          access_token: userAccessToken, fields: 'id,name,account_status', limit: 100,
        });
        for (const account of res.data || []) {
          accounts.set(String(account.id), { ...account, businessId: String(biz.id), businessName: biz.name || '' });
        }
      } catch { /* per-edge failure is non-fatal */ }
    }
  }
  return Array.from(accounts.values());
};

// Business that owns a Page (best-effort, null when not visible).
export const getPageBusinessId = async (pageId, userAccessToken) => {
  try {
    const res = await graphGet(`/${pageId}`, {
      access_token: userAccessToken, fields: 'business', limit: 1,
    });
    return res.business?.id ? String(res.business.id) : null;
  } catch { return null; }
};

// Missing ads_read (or a dead token) surfaces as fb code 10/200 or a
// permission message — the UI must say "re-grant", not "no ads".
export const isAdsReadError = (error) => /\(#10\)|\(#200\)|ads_read|permission/i.test(String(error?.message || ''));

// Full lead payload including ad attribution for per-ad routing.
export const getLeadDetails = async (leadId, pageAccessToken, fallbackUserToken) => {
  try {
    return await graphGet(`/${leadId}`, {
      access_token: pageAccessToken,
      fields: 'id,created_time,field_data,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,is_organic,platform',
    });
  } catch (error) {
    if (!fallbackUserToken) throw error;
    return graphGet(`/${leadId}`, {
      access_token: fallbackUserToken,
      fields: 'id,created_time,field_data,form_id,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,is_organic,platform',
    });
  }
};
