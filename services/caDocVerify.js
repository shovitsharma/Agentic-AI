// Pure verification rules for documents a CA client sends on WhatsApp.
// The model only says what the file looks like; these rules decide whether it
// is the document we asked for and whether it belongs to this client.
import { docLabel, humanDocList, missingDocs } from './caCore.js';

const upper = (value) => String(value || '').trim().toUpperCase();
const normalizeId = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;

const MIME_EXTENSION = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/csv': 'csv',
  'text/plain': 'txt',
};

// Builds the synthetic upload descriptor from WhatsApp media metadata.
export const whatsappFileInfo = ({ inbound = {}, file = {}, mediaId = '' } = {}) => {
  const mime = String(file?.mimeType || inbound?.mime_type || '').toLowerCase().split(';')[0].trim();
  const declared = String(inbound?.filename || '').trim();
  const declaredExt = declared.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase() || '';
  const ext = declaredExt || MIME_EXTENSION[mime] || '';
  if (!ext || !file?.buffer?.length) return null;
  return {
    originalname: declared || `whatsapp-${mediaId}.${ext}`,
    mimetype: mime || 'application/octet-stream',
    size: file.buffer.length,
  };
};

export const HIGH_CONFIDENCE = 0.85;
export const AUTO_ACCEPT_CONFIDENCE = 0.6;

const uniqueDocs = (values) => [...new Set((values || []).map(upper).filter(Boolean))];

// Documents the client still owes. Active follow-ups are the most precise
// signal; without one we fall back to the checklist.
export const resolveExpectedDocs = ({ executions = [], operations = [], client } = {}) => {
  const fromOperations = [];
  for (const operation of operations || []) {
    if (operation?.goal?.kind !== 'document_collection') continue;
    if (operation.goal.documentType) fromOperations.push(operation.goal.documentType);
    if (Array.isArray(operation.goal.documents)) fromOperations.push(...operation.goal.documents);
  }
  for (const execution of executions || []) {
    if (Array.isArray(execution?.documents)) fromOperations.push(...execution.documents);
  }
  const expected = uniqueDocs(fromOperations);
  return expected.length ? expected : uniqueDocs(missingDocs(client));
};

export const resolvePendingDocs = ({ executions = [], operations = [], client } = {}) => {
  const fromOperations = [];
  for (const operation of operations || []) {
    if (operation?.goal?.kind !== 'document_collection') continue;
    if (operation.goal.documentType) fromOperations.push(operation.goal.documentType);
    if (Array.isArray(operation.goal.documents)) fromOperations.push(...operation.goal.documents);
  }
  for (const execution of executions || []) {
    if (Array.isArray(execution?.documents)) fromOperations.push(...execution.documents);
  }
  const operationScope = uniqueDocs(fromOperations);
  const receivedSet = new Set(
    (Array.isArray(client?.receivedDocs) ? client.receivedDocs : [])
      .filter((doc) => ['received', 'verified'].includes(String(doc?.status || 'received')))
      .map((doc) => upper(doc?.docType))
  );
  if (operationScope.length > 0) {
    return operationScope.filter((doc) => !receivedSet.has(upper(doc)));
  }
  return missingDocs(client);
};

const nameTokens = (value) => String(value || '')
  .toLowerCase()
  .replace(/[^a-z0-9\s]/g, ' ')
  .split(/\s+/)
  .filter((token) => token.length >= 3);

export const holderNameMatches = (holderName, clientName) => {
  const holder = new Set(nameTokens(holderName));
  const client = nameTokens(clientName);
  if (!holder.size || !client.length) return null;
  const overlap = client.filter((token) => holder.has(token)).length;
  return overlap >= Math.min(2, client.length);
};

const identityCheck = ({ docType, extractedId, client }) => {
  const id = normalizeId(extractedId);
  if (!id) return { checked: false, matches: null };
  if (docType === 'PAN_CARD') {
    const saved = normalizeId(client?.profile?.pan);
    if (!saved) return { checked: false, matches: null };
    if (!PAN_PATTERN.test(id)) return { checked: false, matches: null };
    return { checked: true, matches: id === saved };
  }
  if (docType === 'GST_CERTIFICATE') {
    const saved = normalizeId(client?.profile?.gstin);
    if (!saved) return { checked: false, matches: null };
    if (!GSTIN_PATTERN.test(id)) return { checked: false, matches: null };
    return { checked: true, matches: id === saved };
  }
  return { checked: false, matches: null };
};

/**
 * Decide how an inbound document should be recorded.
 * Returns the vault status, the verification block and the kind of reply.
 */
export const verifyInboundDoc = ({ classification, expectedDocs = [], client } = {}) => {
  const docType = upper(classification?.docType) || 'OTHER';
  const confidence = Math.min(1, Math.max(0, Number(classification?.confidence) || 0));
  const extractedId = String(classification?.extractedId || '').slice(0, 80);
  const holderName = String(classification?.holderName || '').slice(0, 120);
  const expected = uniqueDocs(expectedDocs);
  const readable = classification?.isReadable !== false;
  const identity = identityCheck({ docType, extractedId, client });
  const nameMatch = holderName ? holderNameMatches(holderName, client?.name) : null;

  const verification = {
    expectedDocs: expected,
    confidence,
    extractedId,
    idMatch: identity.matches,
    holderName,
    nameMatch,
    reason: String(classification?.reason || '').slice(0, 300),
    checkedAt: new Date(),
  };

  if (!readable || docType === 'OTHER') {
    return { docStatus: 'received', verification: { ...verification, status: 'unrecognized' }, replyKind: 'unrecognized' };
  }

  if (identity.checked && identity.matches === false && confidence >= HIGH_CONFIDENCE) {
    return { docStatus: 'rejected', verification: { ...verification, status: 'identity_mismatch' }, replyKind: 'identity_mismatch' };
  }

  if (expected.includes(docType)) {
    const needsReview = confidence < AUTO_ACCEPT_CONFIDENCE || nameMatch === false || (identity.checked && identity.matches === false);
    return {
      docStatus: 'received',
      verification: { ...verification, status: needsReview ? 'needs_review' : 'matched' },
      replyKind: 'accepted',
    };
  }

  return { docStatus: 'received', verification: { ...verification, status: 'unexpected' }, replyKind: 'unexpected' };
};

const shortList = (docs, customDocTypes) => {
  const labels = (docs || []).map((doc) => docLabel(doc, customDocTypes));
  if (labels.length <= 3) return humanDocList(docs, customDocTypes);
  return `${labels.slice(0, 3).join(', ')} and ${labels.length - 3} more`;
};

/** Short transactional reply sent within the 24-hour WhatsApp window. */
export const buildDocReply = ({ clientName, customDocTypes = [], docType, verification = {}, pendingDocs = [] } = {}) => {
  const name = String(clientName || '').trim() || 'there';
  const label = docLabel(docType, customDocTypes);
  const pending = shortList(pendingDocs, customDocTypes);
  const status = verification?.status;

  if (status === 'unrecognized') {
    return pending
      ? `We received a file from ${name} but could not read it. Please resend ${pending} as a PDF or a clear photo.`
      : `We received a file from ${name} but could not read it. Please resend it as a PDF or a clear photo.`;
  }
  if (status === 'identity_mismatch') {
    return `This ${label} does not match the details we have for ${name}. Please send ${name}'s own ${label}.`;
  }
  if (status === 'unexpected') {
    return pending
      ? `We received your ${label}. We still need ${pending}.`
      : `We received your ${label}. Nothing else is pending, thank you.`;
  }
  return pending
    ? `Thank you ${name}. We received your ${label}. We still need ${pending}.`
    : `Thank you ${name}. We received your ${label}. Nothing else is pending.`;
};
