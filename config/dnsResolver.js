import dns from 'dns';

const FALLBACK_SERVERS = ['8.8.8.8', '1.1.1.1'];
const PROBE_HOST = '_mongodb._tcp.cluster0.r3eqs.mongodb.net';
const PROBE_TIMEOUT_MS = 5000;

const probeServers = (servers) =>
  new Promise((resolve) => {
    if (servers) {
      try {
        dns.setServers(servers);
      } catch (error) {
        console.error('[DNS] Invalid server list:', error.message);
        return resolve(false);
      }
    }

    const timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
    dns.promises.resolveSrv(PROBE_HOST)
      .then(() => { clearTimeout(timer); resolve(true); })
      .catch(() => { clearTimeout(timer); resolve(false); });
  });

const ensureDnsServers = async () => {
  if (await probeServers(null)) {
    return;
  }

  const originalServers = dns.getServers();

  if (await probeServers(FALLBACK_SERVERS)) {
    console.warn('[DNS] System resolver failed; overriding with public DNS:', FALLBACK_SERVERS.join(', '));
    return;
  }

  try {
    dns.setServers(originalServers);
    console.error('[DNS] Public DNS failed too; restored system resolver');
  } catch (error) {
    console.error('[DNS] Failed to restore system resolver:', error.message);
  }
};

const dnsReadyPromise = ensureDnsServers();

export { ensureDnsServers, dnsReadyPromise };
