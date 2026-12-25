// Private CA document storage on Cloudinary.
// Files are uploaded as `type: 'private'` under an unguessable key and can only
// be opened through a short-lived signed URL. Nothing is written to /uploads.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import cloudinary from '../config/cloudinary.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { logger } from '../utils/logger.js';

export const MAX_CA_DOC_BYTES = 15 * 1024 * 1024;
export const CA_DOC_URL_TTL_SECONDS = 300;

const EXTENSION_MIME = {
  pdf: ['application/pdf'],
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  png: ['image/png'],
  webp: ['image/webp'],
  heic: ['image/heic', 'image/heif'],
  heif: ['image/heic', 'image/heif'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  csv: ['text/csv', 'application/csv', 'text/plain'],
  txt: ['text/plain'],
};

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'bat', 'cmd', 'com', 'scr', 'msi', 'ps1', 'vbs', 'js', 'mjs', 'cjs',
  'sh', 'bash', 'dll', 'jar', 'apk', 'dmg', 'iso', 'php', 'py', 'rb', 'pl',
]);

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'pdf']);

export const isStorageConfigured = () => Boolean(
  String(process.env.CLOUD_NAME || '').trim()
  && String(process.env.CLOUD_API_KEY || '').trim()
  && String(process.env.CLOUD_API_SECRET || '').trim()
);

export const extensionOf = (filename) => {
  const match = String(filename || '').trim().toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return match ? match[1] : '';
};

/** Validate type and size before anything is sent to storage. */
export const validateCaUpload = ({ originalname, mimetype, size } = {}) => {
  const ext = extensionOf(originalname);
  const bytes = Number(size) || 0;
  const mime = String(mimetype || '').toLowerCase().split(';')[0].trim();

  if (!ext) return { ok: false, error: 'Upload a PDF, image, Word, Excel, CSV, or text file.' };
  if (BLOCKED_EXTENSIONS.has(ext)) return { ok: false, error: 'This file type is not allowed for client documents.' };
  if (!EXTENSION_MIME[ext]) return { ok: false, error: 'Upload a PDF, image, Word, Excel, CSV, or text file.' };
  if (!bytes) return { ok: false, error: 'The uploaded file is empty.' };
  if (bytes > MAX_CA_DOC_BYTES) return { ok: false, error: 'Files must be 15 MB or smaller.' };

  const expected = EXTENSION_MIME[ext];
  if (mime && mime !== 'application/octet-stream' && !expected.includes(mime)) {
    return { ok: false, error: `The file contents do not match a .${ext} document.` };
  }

  return { ok: true, ext, mime: mime || expected[0], resourceType: IMAGE_EXTENSIONS.has(ext) ? 'image' : 'raw' };
};

/** Workspace/client/financial-year style folder with an unguessable leaf. */
export const buildCaDocPublicId = ({ ownerId, clientId, now = new Date() }) => {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  return `ca-docs/${ownerId}/${clientId}/${year}-${month}/${crypto.randomUUID()}`;
};

const optionalScan = async (buffer, file) => {
  const hook = String(process.env.CA_MALWARE_SCAN_WEBHOOK || '').trim();
  if (!hook) return { clean: true, skipped: true };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: file.mimetype || 'application/octet-stream' }), file.originalname);
    const response = await fetch(hook, { method: 'POST', body: form, signal: controller.signal });
    if (!response.ok) throw new Error(`scan returned ${response.status}`);
    const result = await response.json().catch(() => ({}));
    if (result?.clean === false) return { clean: false };
    return { clean: true };
  } catch (error) {
    logger.error('ca_document_scan_failed', { error: error?.message || String(error) });
    // Fail closed: an unreachable scanner must not let files through.
    throw new ErrorHandler(503, 'Document scanning is unavailable. Please try again.');
  } finally {
    clearTimeout(timer);
  }
};

export const uploadCaDocument = async (buffer, file, { ownerId, clientId }) => {
  if (!isStorageConfigured()) {
    throw new ErrorHandler(503, 'Document storage is not configured. Add Cloudinary credentials to the server environment.');
  }
  const validation = validateCaUpload(file);
  if (!validation.ok) throw new ErrorHandler(400, validation.error);

  const scan = await optionalScan(buffer, file);
  if (!scan.clean) throw new ErrorHandler(400, 'The file did not pass the security scan.');

  const publicId = buildCaDocPublicId({ ownerId, clientId });
  const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

  let uploaded;
  try {
    uploaded = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream({
        resource_type: validation.resourceType,
        type: 'private',
        public_id: publicId,
        format: validation.ext,
        overwrite: false,
        use_filename: false,
      }, (error, result) => (error ? reject(error) : resolve(result)));
      Readable.from(buffer).pipe(stream);
    });
  } catch (error) {
    logger.error('ca_document_upload_failed', { error: error?.message || String(error), clientId });
    throw new ErrorHandler(502, 'Could not store this document. Please try again.');
  }

  return {
    provider: 'cloudinary',
    publicId: uploaded.public_id || publicId,
    resourceType: validation.resourceType,
    format: uploaded.format || validation.ext,
    mimeType: validation.mime,
    bytes: buffer.length,
    checksum,
    originalName: String(file.originalname || '').slice(0, 200),
    uploadedAt: new Date(),
  };
};

export const createCaDocDownloadUrl = (storage, { inline = false } = {}) => {
  if (!isStorageConfigured() || !storage?.publicId) {
    throw new ErrorHandler(503, 'Document storage is not configured.');
  }
  const expiresAt = Math.floor(Date.now() / 1000) + CA_DOC_URL_TTL_SECONDS;
  const url = cloudinary.utils.private_download_url(storage.publicId, storage.format, {
    resource_type: storage.resourceType || 'image',
    type: 'private',
    expires_at: expiresAt,
    attachment: !inline,
  });
  return { url, expiresAt: new Date(expiresAt * 1000).toISOString() };
};

export const deleteCaDocument = async (storage) => {
  if (!isStorageConfigured() || !storage?.publicId) return { skipped: true };
  try {
    await cloudinary.uploader.destroy(storage.publicId, {
      resource_type: storage.resourceType || 'image',
      type: 'private',
      invalidate: true,
    });
    return { deleted: true };
  } catch (error) {
    // Removal should still succeed for the client record; log the orphan.
    logger.error('ca_document_delete_failed', {
      error: error?.message || String(error),
      publicId: storage.publicId,
    });
    return { deleted: false };
  }
};
