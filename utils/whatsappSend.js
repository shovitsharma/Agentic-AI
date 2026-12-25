// Pure send-path rules for WhatsApp Cloud API (no I/O): 24h customer-service
// window checks and template variable counting. Tested in
// scripts/whatsapp-e2e.test.mjs; controllers must use these, not copies.
export const WINDOW_MS = 24 * 60 * 60 * 1000;

// True when free-text may go out: an inbound exists inside the window.
// Boundary-exact: exactly 24h old counts as expired (matches Meta).
export const isWindowOpen = (lastInboundAt, now = Date.now()) => {
  if (!lastInboundAt) return false;
  const at = new Date(lastInboundAt).getTime();
  if (Number.isNaN(at)) return false;
  return now - at < WINDOW_MS;
};

// Highest {{n}} placeholder in a template body = required variable count.
export const countTemplateVars = (bodyText) => {
  const text = String(bodyText || '');
  const matches = Array.from(text.matchAll(/\{\{(\d+)\}\}/g), (m) => Number(m[1]));
  return matches.length ? Math.max(0, ...matches) : 0;
};
