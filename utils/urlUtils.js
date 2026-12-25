export const getBaseUrl = (req, forceHttps = true) => {
  const host = req.get('host');

  // The local API listens on plain HTTP. Forcing HTTPS on localhost produces
  // a URL that browsers cannot load and hides the real recording response.
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host || '')) {
    return `${req.protocol}://${host}`;
  }

  if (forceHttps || process.env.NODE_ENV === 'production') {
    return `https://${host}`;
  }

  return `${req.protocol}://${host}`;
};

export const generateSecureRecordingUrl = (req, callType, campaignName, agentId, calledFrom, filename, date) => {
  const baseUrl = getBaseUrl(req, true);

  if (callType === 'outbound') {
    return `${baseUrl}/api/recordings/file/${encodeURIComponent(campaignName)}/${encodeURIComponent(agentId)}/${encodeURIComponent(calledFrom)}/${encodeURIComponent(filename)}?date=${date}`;
  }
  return `${baseUrl}/api/recordings/inbound/${encodeURIComponent(calledFrom)}/${encodeURIComponent(filename)}?date=${date}`;
};
