import { Readable } from 'stream';
import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import { coerceValue, fieldMap, sanitizeKey, toCsvLine } from '../utils/masterDataFields.js';
import { normalizePhoneNumber } from '../utils/phone.js';

const { GridFSBucket } = mongoose.mongo;
const BUCKET_NAME = 'masterDataImports';
const MAX_ROWS = 200000;

const bucket = () => new GridFSBucket(mongoose.connection.db, { bucketName: BUCKET_NAME });

const plainCell = (value) => {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || '').join('');
    if (value.text !== undefined) return String(value.text);
    if (value.result !== undefined) return plainCell(value.result);
    if (value.hyperlink !== undefined) return String(value.hyperlink);
    return String(value);
  }
  return String(value);
};

const isCsvFile = (fileName = '') => String(fileName).toLowerCase().endsWith('.csv');

export const loadWorkbook = async (buffer, fileName) => {
  const workbook = new ExcelJS.Workbook();
  if (isCsvFile(fileName)) {
    await workbook.csv.read(Readable.from(buffer));
  } else {
    await workbook.xlsx.load(buffer);
  }
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error('The file has no sheet with people in it.');
  return worksheet;
};

export const readHeaders = (worksheet) => {
  const headerRow = worksheet.getRow(1);
  const columnCount = Math.max(worksheet.columnCount || 0, headerRow.cellCount || 0, 1);
  const headers = [];
  for (let index = 1; index <= columnCount; index += 1) {
    const label = plainCell(headerRow.getCell(index).value).replace(/^\uFEFF/, '').trim();
    if (label) headers.push({ index, label });
  }
  return headers;
};

export const readRows = (worksheet) => {
  const rows = [];
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const values = [];
    const columnCount = Math.max(worksheet.columnCount || 0, row.cellCount || 0);
    for (let index = 1; index <= columnCount; index += 1) {
      values[index] = plainCell(row.getCell(index).value);
    }
    if (values.some((value) => String(value ?? '').trim() !== '')) rows.push({ rowNumber, values });
    if (rows.length > MAX_ROWS) throw new Error('This file has too many rows. Please split it into smaller files.');
  });
  return rows;
};

export const detectMapping = (headers = []) => {
  const mapping = {};
  const find = (patterns) => headers.find((header) => patterns.some((pattern) => pattern.test(header.label)))?.index;
  const phone = find([/\bphone\b/i, /\bmobile\b/i, /\bwhatsapp\b/i, /\bcell\b/i, /\bnumber\b/i]);
  const name = find([/\bname\b/i, /\bcustomer\b/i, /\bcontact person\b/i]);
  const email = find([/\be-?mail\b/i]);
  if (phone) mapping.phone = phone;
  if (name) mapping.name = name;
  if (email) mapping.email = email;
  return mapping;
};

export const suggestFieldMapping = (headers = [], fields = []) => {
  const suggested = detectMapping(headers);
  for (const field of fields) {
    if (suggested[field.key]) continue;
    const byLabel = headers.find((header) => header.label.trim().toLowerCase() === String(field.label).trim().toLowerCase());
    const byKey = headers.find((header) => sanitizeKey(header.label) === field.key);
    if (byLabel || byKey) suggested[field.key] = (byLabel || byKey).index;
  }
  return suggested;
};

export const parseWorkbook = async (buffer, fileName) => {
  const worksheet = await loadWorkbook(buffer, fileName);
  const headers = readHeaders(worksheet);
  const rows = readRows(worksheet);
  return { headers, rows, totalRows: rows.length, worksheet };
};

export const buildContactFromRow = ({ values, fields, mapping, defaultCountryCode }) => {
  const byKey = fieldMap(fields);
  const phoneField = byKey.get('phone');
  const phoneColumn = Number(mapping?.phone);
  const phoneRaw = phoneColumn ? values[phoneColumn] : '';
  const phone = normalizePhoneNumber(phoneRaw, defaultCountryCode || '91');
  if (!phone) {
    return { ok: false, message: 'This row needs a valid phone number (at least 10 digits).' };
  }

  const data = {};
  for (const field of fields) {
    if (field.key === 'phone') continue;
    const column = Number(mapping?.[field.key]);
    if (!column) {
      if (field.required) return { ok: false, message: `${field.label} is required.` };
      continue;
    }
    const result = coerceValue({ ...field, type: 'text' }, values[column]);
    if (!result.ok) return result;
    if (result.value !== undefined) data[field.key] = result.value;
  }

  if (phoneField?.required && !phone) return { ok: false, message: 'Phone is required.' };
  return { ok: true, phone, phoneRaw: String(phoneRaw ?? '').trim(), data };
};

export const buildImportContactUpsert = ({ workspaceId, sheetId, importJobId, duplicatePolicy, contact, now }) => {
  const base = { workspaceId, sheetId, phone: contact.phone };
  const insert = {
    workspaceId,
    sheetId,
    phone: contact.phone,
    phoneRaw: contact.phoneRaw,
    data: contact.data,
    searchText: contact.searchText,
    source: 'import',
    importJobId,
    createdAt: now
  };
  const update = duplicatePolicy === 'overwrite'
    ? {
        $set: {
          phoneRaw: contact.phoneRaw,
          data: contact.data,
          searchText: contact.searchText,
          source: 'import',
          importJobId,
          updatedAt: now
        },
        $setOnInsert: {
          workspaceId,
          sheetId,
          phone: contact.phone,
          createdAt: now
        }
      }
    : { $setOnInsert: { ...insert, updatedAt: now } };
  return { updateOne: { filter: base, update, upsert: true } };
};

export const saveUpload = (buffer, fileName) => new Promise((resolve, reject) => {
  const id = new mongoose.Types.ObjectId();
  const stream = bucket().openUploadStreamWithId(id, fileName);
  stream.on('error', reject);
  stream.on('finish', () => resolve(id));
  stream.end(buffer);
});

export const readUpload = (fileId) => new Promise((resolve, reject) => {
  const chunks = [];
  const stream = bucket().openDownloadStream(new mongoose.Types.ObjectId(fileId));
  stream.on('data', (chunk) => chunks.push(chunk));
  stream.on('error', reject);
  stream.on('end', () => resolve(Buffer.concat(chunks)));
});

export const deleteUpload = async (fileId) => {
  if (!fileId) return;
  try {
    await bucket().delete(new mongoose.Types.ObjectId(fileId));
  } catch {
    // The file may already have been removed; a missing import file is not fatal.
  }
};

export const makeErrorCsv = (errors = []) => {
  return [toCsvLine(['Row', 'Reason']), ...errors.map((item) => toCsvLine([item.row, item.message]))].join('\n') + '\n';
};
