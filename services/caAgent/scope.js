import mongoose from 'mongoose';

// Everything the assistant is allowed to see is decided here, in code, never in a prompt.
//
//   owner            the workspace
//   clientScope      the staff member's client filter (assigned clients / branch), from caWorkspace middleware
//   scopedClientIds  null = no restriction, array = only these clients (an empty array means none)
//   pinnedClientId   set when the chat was opened inside one client's page
//   timezone         the firm's timezone, used to show every date

export const makeScope = ({
  owner,
  clientScope = {},
  scopedClientIds = null,
  timezone = 'Asia/Kolkata',
  pinnedClientId = null,
} = {}) => ({
  owner,
  clientScope: clientScope || {},
  scopedClientIds: Array.isArray(scopedClientIds) ? scopedClientIds : null,
  timezone: timezone || 'Asia/Kolkata',
  pinnedClientId: pinnedClientId || null,
});

export const toObjectId = (value) => (mongoose.isValidObjectId(value) ? new mongoose.Types.ObjectId(String(value)) : null);

// The access limit and the specific lookup are combined with $and so neither can override the other.
export const clientQuery = (scope, extra = {}) => ({
  $and: [{ owner: scope.owner, archivedAt: null }, scope.clientScope || {}, extra],
});

// Operations are visible when they involve at least one client the staff member may see.
export const operationScopeFilter = (scope) => {
  if (scope.scopedClientIds === null) return {};
  return { $or: [{ 'goal.client': { $in: scope.scopedClientIds } }, { 'goal.clients': { $in: scope.scopedClientIds } }] };
};

// For collections keyed by a single `client` field (tasks, attempts, invoices, events).
export const clientFieldFilter = (scope, field = 'client') => (
  scope.scopedClientIds === null ? {} : { [field]: { $in: scope.scopedClientIds } }
);

export const canSeeClient = async (scope, CaClient, clientId) => {
  const id = toObjectId(clientId);
  if (!id) return null;
  return CaClient.findOne(clientQuery(scope, { _id: id })).lean();
};

// ---- dates: always shown in the firm's timezone, with the exact ISO time alongside ----

export const formatLocal = (value, timezone) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: timezone || 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);
};

export const stamp = (value, timezone) => {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return { at: formatLocal(date, timezone), iso: date.toISOString() };
};

export const rupees = (paise) => (Number.isFinite(Number(paise)) ? Math.round(Number(paise)) / 100 : null);

export const clip = (text, max = 240) => {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

export const upper = (value) => String(value || '').trim().toUpperCase();
export const squash = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
