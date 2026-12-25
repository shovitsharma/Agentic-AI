// Consent and template approval gate: no automated WhatsApp leaves the platform
// unless the client has opted in and the configured template is an approved one.
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';

export const CONSENT_STATUSES = ['unknown', 'opted_in', 'opted_out'];

export const CONSENT_LABELS = {
  unknown: 'Not recorded',
  opted_in: 'Opted in',
  opted_out: 'Opted out',
};

export const normalizeConsentInput = (input = {}) => {
  const status = String(input.status || '').trim().toLowerCase();
  if (!CONSENT_STATUSES.includes(status)) return { ok: false, error: `Unknown consent status: ${status || 'empty'}` };
  return {
    ok: true,
    consent: {
      status,
      note: String(input.note || '').trim().slice(0, 200),
      source: String(input.source || 'manual').trim().slice(0, 40) || 'manual',
    },
  };
};

export const hasWhatsAppConsent = (client) => client?.whatsappConsent?.status !== 'opted_out';

// Pure half of the gate, so the rules can be tested without a database.
export const consentBlockReason = (client) => {
  if (!client?.phone) return 'no-phone';
  if (!hasWhatsAppConsent(client)) return 'no-consent';
  return null;
};

const findApprovedTemplate = async ({ workspaceId, name, language = '' }) => {
  if (!name) return { template: null, reason: 'no-template' };
  const rows = await WhatsAppTemplate.find({ workspaceId, name })
    .select('name language status')
    .limit(20)
    .lean();
  if (!rows.length) return { template: null, reason: 'template-not-approved' };
  const approved = language
    ? rows.find((row) => row.status === 'APPROVED' && String(row.language || '') === language)
    : null;
  const template = approved || rows.find((row) => row.status === 'APPROVED') || null;
  return { template, reason: template ? null : 'template-not-approved' };
};

/**
 * Returns { ok: true, templateName, templateLanguage } when a send is allowed,
 * otherwise { ok: false, reason } where reason is one of:
 * no-phone, no-consent, no-template, template-not-approved.
 */
export const whatsappGate = async ({ client, workspaceId, templateName, templateLanguage = 'en' }) => {
  const blocked = consentBlockReason(client);
  if (blocked) return { ok: false, reason: blocked };
  const { template, reason } = await findApprovedTemplate({
    workspaceId,
    name: String(templateName || '').trim(),
    language: String(templateLanguage || '').trim(),
  });
  if (!template) return { ok: false, reason };
  return { ok: true, templateName: template.name, templateLanguage: template.language || templateLanguage };
};
