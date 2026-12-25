// Pure lead rules. The controller owns workspace/employee lookups so this file
// can be unit tested without MongoDB.
import { normalizePhoneNumber } from '../utils/phone.js';

export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'proposal', 'converted', 'lost'];
export const LEAD_PIPELINE_STATUSES = ['new', 'contacted', 'qualified', 'proposal', 'lost'];
export const LEAD_SOURCES = ['website', 'whatsapp', 'referral', 'walk_in', 'call', 'manual', 'other'];

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const EMAIL_PATTERN = /^\S+@\S+\.\S+$/;

/** Validate a lead create/patch payload. Omitted keys are left untouched. */
export const normalizeLeadInput = (input = {}, { partial = false } = {}) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Lead must be an object.' };
  }

  const lead = {};
  if (input.name !== undefined || !partial) {
    const name = text(input.name, 120);
    if (!name) return { ok: false, error: 'Give the lead a name.' };
    lead.name = name;
  }
  if (input.phone !== undefined || !partial) {
    const phone = normalizePhoneNumber(input.phone);
    if (!phone) return { ok: false, error: 'A valid phone number is required.' };
    lead.phone = phone;
  }
  if (input.email !== undefined) {
    const email = text(input.email, 200).toLowerCase();
    if (email && !EMAIL_PATTERN.test(email)) return { ok: false, error: 'Enter a valid email address.' };
    lead.email = email;
  }
  if (input.business !== undefined) lead.business = text(input.business, 160);
  if (input.requirement !== undefined) lead.requirement = text(input.requirement, 500);
  if (input.notes !== undefined) lead.notes = text(input.notes, 2000);

  if (input.source !== undefined) {
    const source = text(input.source, 20).toLowerCase();
    if (!LEAD_SOURCES.includes(source)) return { ok: false, error: 'Choose a valid lead source.' };
    lead.source = source;
  }
  if (input.status !== undefined) {
    const status = text(input.status, 20).toLowerCase();
    if (!LEAD_STATUSES.includes(status)) return { ok: false, error: 'Choose a valid lead status.' };
    if (status === 'converted') return { ok: false, error: 'Use the convert action to close a lead as converted.' };
    lead.status = status;
  }
  if (input.followUpAt !== undefined) {
    if (input.followUpAt === null || input.followUpAt === '') lead.followUpAt = null;
    else {
      const followUpAt = new Date(input.followUpAt);
      if (Number.isNaN(followUpAt.getTime())) return { ok: false, error: 'Follow-up date is not valid.' };
      lead.followUpAt = followUpAt;
    }
  }

  return { ok: true, lead };
};

/** Bucket a follow-up date for the dashboard's filters. */
export const followUpBucket = (followUpAt, now = new Date()) => {
  if (!followUpAt) return 'none';
  const at = new Date(followUpAt).getTime();
  if (Number.isNaN(at)) return 'none';
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (at < now.getTime()) return 'overdue';
  if (at < startOfToday.getTime() + 24 * 3600_000) return 'today';
  if (at < startOfToday.getTime() + 7 * 24 * 3600_000) return 'week';
  return 'later';
};

/** Validate an unauthenticated website enquiry. The honeypot is checked before
 * consent so bots receive the same generic success response as real visitors. */
export const normalizePublicEnquiryInput = (input = {}) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Enquiry must be an object.' };
  }
  if (String(input.companyWebsite ?? '').trim()) return { ok: true, spam: true };
  if (input.consent !== true) {
    return { ok: false, error: 'Please agree to be contacted about this enquiry.' };
  }
  const parsed = normalizeLeadInput({
    name: input.name,
    phone: input.phone,
    email: input.email,
    business: input.business,
    requirement: input.requirement,
    source: 'website',
    status: 'new',
  }, { partial: false });
  if (!parsed.ok) return parsed;
  if (!parsed.lead.requirement) {
    return { ok: false, error: 'Tell us what you need help with.' };
  }
  return { ok: true, lead: { ...parsed.lead, source: 'website', status: 'new' } };
};
