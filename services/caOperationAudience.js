// Resolves which clients a multi-client operation should contact and which
// documents each one still owes. Pure rules live in this module so the
// planner, review screen and activation all agree on the same audience.
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';

export const MAX_AUDIENCE = 200;
export const STAGGER_MS = 20_000;

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const upper = (value) => String(value || '').trim().toUpperCase();

export const receivedDocTypes = (client) => new Set(
  (client?.receivedDocs || [])
    .filter((doc) => ['received', 'verified'].includes(String(doc?.status || 'received')))
    .map((doc) => upper(doc?.docType)),
);

export const pendingDocuments = ({ client, engagements = [], service = '', documents = [], allPendingDocs = false, forceDocuments = false }) => {
  const received = receivedDocTypes(client);
  const scoped = (engagements || []).filter((engagement) => !service || String(engagement?.service || '').toLowerCase().includes(String(service).toLowerCase()));
  const required = new Set([
    ...scoped.flatMap((engagement) => engagement?.requiredDocs || []).map(upper),
    ...(client?.requiredDocs || []).map(upper),
  ].filter(Boolean));
  let wanted;
  if (allPendingDocs) {
    const fromEngagements = [...new Set(scoped.flatMap((engagement) => engagement?.requiredDocs || []).map(upper).filter(Boolean))];
    // Legacy clients may predate engagements; fall back to their checklist.
    wanted = fromEngagements.length ? fromEngagements : [...new Set((client?.requiredDocs || []).map(upper).filter(Boolean))];
  } else {
    const explicit = [...new Set((documents || []).map(upper).filter(Boolean))];
    // Explicitly selected clients are honoured even when the requested document
    // is not on their checklist, so staff can ask for any document they choose.
    wanted = forceDocuments ? explicit : explicit.filter((doc) => !required.size || required.has(doc));
  }
  return wanted.filter((doc) => !received.has(doc));
};

export const audienceSkipReason = ({ client, documents = [], allPendingDocs = false, forceDocuments = false }) => {
  if (allPendingDocs) return 'nothing_pending';
  const received = receivedDocTypes(client);
  const requested = [...new Set((documents || []).map(upper).filter(Boolean))];
  if (requested.length && requested.every((doc) => received.has(doc))) return 'already_submitted';
  return forceDocuments ? 'already_submitted' : 'not_required';
};

export const resolveAudience = async ({ owner, clientScope = {}, mode = 'group', service = '', clientIds = [] }) => {
  if (mode !== 'group') return { clients: [], total: 0, capped: false };
  const base = { owner, archivedAt: null, ...clientScope };
  const select = 'name phone email services serviceType requiredDocs receivedDocs branchId';
  if (service) {
    // Substring match mirrors how staff describe services ("GST" covers GST
    // Registration and GST Return) while still scoped to the authorized branch.
    const rx = new RegExp(escapeRegex(service), 'i');
    const filter = { ...base, $and: [{ $or: [{ services: rx }, { serviceType: rx }] }] };
    const total = await CaClient.countDocuments(filter);
    const clients = await CaClient.find(filter).select(select).sort({ name: 1 }).limit(MAX_AUDIENCE).lean();
    return { clients, total, capped: total > MAX_AUDIENCE };
  }
  const ids = [...new Set((clientIds || []).map(String).filter(Boolean))].slice(0, MAX_AUDIENCE);
  if (!ids.length) return { clients: [], total: 0, capped: false };
  const clients = await CaClient.find({ ...base, _id: { $in: ids } }).select(select).lean();
  return { clients, total: clients.length, capped: false };
};

export const loadEngagements = async (owner, clientIds = []) => {
  const byClient = new Map();
  if (!clientIds.length) return byClient;
  const rows = await CaEngagement.find({ owner, client: { $in: clientIds }, archivedAt: null })
    .select('client service requiredDocs')
    .lean();
  for (const row of rows) {
    const key = String(row.client);
    if (!byClient.has(key)) byClient.set(key, []);
    byClient.get(key).push(row);
  }
  return byClient;
};

export const buildAudiencePlan = async ({ owner, clientScope = {}, mode = 'group', service = '', clientIds = [], documents = [], allPendingDocs = false, forceDocuments = false }) => {
  const audience = await resolveAudience({ owner, clientScope, mode, service, clientIds });
  const engagements = await loadEngagements(owner, audience.clients.map((client) => client._id));
  const eligible = [];
  const skipped = [];
  let documentCount = 0;
  for (const client of audience.clients) {
    const pending = pendingDocuments({
      client,
      engagements: engagements.get(String(client._id)) || [],
      service,
      documents,
      allPendingDocs,
      forceDocuments,
    });
    if (pending.length) {
      eligible.push({ client, pending });
      documentCount += pending.length;
      continue;
    }
    skipped.push({ client: client._id, name: client.name, reason: audienceSkipReason({ client, documents, allPendingDocs, forceDocuments }) });
  }
  if (!service) {
    const found = new Set(audience.clients.map((client) => String(client._id)));
    for (const id of clientIds || []) {
      if (!found.has(String(id))) skipped.push({ client: id, name: '', reason: 'archived_or_missing' });
    }
  }
  return { ...audience, eligible, skipped, eligibleCount: eligible.length, documentCount };
};
