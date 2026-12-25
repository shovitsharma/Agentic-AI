import { reconcileStuckFbLeads } from '../workers/fbLeadProcessor.js';

const INTERVAL_MS = Number(process.env.FB_LEAD_RECONCILE_MS || 15 * 60_000);

const startFbLeadScheduler = () => {
  const tick = () => reconcileStuckFbLeads().catch((err) => console.error('[FBLead] reconciler tick failed:', err.message));
  setInterval(tick, INTERVAL_MS).unref?.();
  console.log(`[FBLead] reconciler scheduled every ${Math.round(INTERVAL_MS / 60000)}m`);
};

export default startFbLeadScheduler;
