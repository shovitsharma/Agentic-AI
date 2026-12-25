// The engagement checklist is the single source of truth for "what is still
// pending". Request states live here; the stored file decides received /
// verified / rejected so the two can never disagree.

export const REQUEST_STATES = ['required', 'requested', 'sent', 'waived'];
export const PENDING_STATES = ['required', 'requested', 'sent'];

export const buildChecklist = (docTypes = []) => {
  const seen = new Set();
  const rows = [];
  for (const value of docTypes) {
    const docType = String(value || '').trim();
    if (!docType || seen.has(docType)) continue;
    seen.add(docType);
    rows.push({ docType, status: 'required', note: '', custom: false });
  }
  return rows;
};

export const requiredDocsFromChecklist = (checklist = []) => [
  ...new Set(checklist.filter((entry) => entry?.status !== 'waived').map((entry) => entry?.docType).filter(Boolean)),
];

/** Entries with the request state merged with whatever the stored file says. */
export const serializeChecklist = (checklist = [], receivedDocs = []) => {
  const filesByType = new Map();
  for (const doc of receivedDocs || []) filesByType.set(doc.docType, doc);
  return (checklist || []).map((entry) => {
    const doc = filesByType.get(entry.docType);
    return {
      _id: entry._id,
      docType: entry.docType,
      status: doc ? doc.status : entry.status,
      requestStatus: entry.status,
      note: entry.note || '',
      custom: Boolean(entry.custom),
      requestedAt: entry.requestedAt || null,
      waivedAt: entry.waivedAt || null,
      receivedAt: doc?.receivedAt || null,
      version: doc?.version || 0,
      hasFile: Boolean(doc?.storage?.publicId),
    };
  });
};

export const pendingDocTypes = (checklist = [], receivedDocs = []) => serializeChecklist(checklist, receivedDocs)
  .filter((row) => PENDING_STATES.includes(row.status))
  .map((row) => row.docType);

/** Build a checklist for a new engagement, or backfill one created earlier. */
export const ensureChecklist = (engagement, docTypes) => {
  if (Array.isArray(engagement.docChecklist) && engagement.docChecklist.length) return engagement.docChecklist;
  // The engagement's own requirements win; the fallback only seeds new rows.
  const source = engagement.requiredDocs?.length
    ? engagement.requiredDocs
    : (Array.isArray(docTypes) ? docTypes : []);
  for (const row of buildChecklist(source)) engagement.docChecklist.push(row);
  if (engagement.docChecklist.length) engagement.requiredDocs = requiredDocsFromChecklist(engagement.docChecklist);
  return engagement.docChecklist;
};
