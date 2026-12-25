import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import MasterSheet from '../models/MasterSheet.js';
import MasterContact from '../models/MasterContact.js';
import MasterGroupMember from '../models/MasterGroupMember.js';
import User from '../models/User.js';
import {
  buildSearchText,
  coerceValue,
  fieldMap,
  normalizeFields,
  sanitizeKey,
  toCsvLine,
  fieldLabelKey
} from '../utils/masterDataFields.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { removeContactMemberships, removeSheetMemberships } from '../services/masterDataService.js';

const workspace = (req) => req.workspaceId || req.user._id;
const cleanName = (value, emptyMessage) => {
  const name = String(value || '').trim();
  if (!name) throw new ErrorHandler(400, emptyMessage);
  if (name.length > 120) throw new ErrorHandler(400, 'This name is too long. Use 120 letters or fewer.');
  return name;
};
const cleanDescription = (value) => String(value || '').trim().slice(0, 300);
const normalPage = (query) => {
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 200);
  return { page, limit, skip: (page - 1) * limit };
};

const findSheet = async (req, id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(404, 'List not found');
  const sheet = await MasterSheet.findOne({ _id: id, workspaceId: workspace(req) });
  if (!sheet) throw new ErrorHandler(404, 'List not found');
  return sheet;
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseFilters = (raw, fields) => {
  if (!raw) return [];
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new ErrorHandler(400, 'Filters are not valid.');
  }
  if (!Array.isArray(parsed)) throw new ErrorHandler(400, 'Filters must be a list.');
  const allowed = new Set(fields.map((field) => field.key));
  return parsed
    .filter((item) => item && allowed.has(String(item.key)))
    .slice(0, 20);
};

const buildContactQuery = (req, sheet) => {
  const query = { workspaceId: workspace(req), sheetId: sheet._id };
  const q = String(req.query.q || '').trim();
  if (q) {
    const regex = new RegExp(escapeRegex(q), 'i');
    query.$or = [{ phone: regex }, { searchText: regex }];
  }
  const filters = parseFilters(req.query.filters, sheet.fields || []);
  if (filters.length) {
    query.$and = filters.map((item) => {
      const key = `data.${item.key}`;
      if (item.op === 'contains') return { [key]: new RegExp(escapeRegex(item.value), 'i') };
      if (item.op === 'notEmpty') return { [key]: { $nin: [null, ''] } };
      return { [key]: item.value };
    });
  }
  return query;
};

const buildSort = (raw, fields) => {
  const allowed = new Map([['_id', '_id'], ['createdAt', 'createdAt'], ['phone', 'phone']]);
  for (const field of fields) if (field.indexed) allowed.set(field.key, `data.${field.key}`);
  if (fields.some((field) => field.key === 'name')) allowed.set('name', 'data.name');
  const value = String(raw || '').trim();
  const descending = value.startsWith('-');
  const key = value.replace(/^-/, '');
  return { [allowed.get(key) || '_id']: descending ? -1 : 1 };
};

const contactValues = (sheet, input = {}) => {
  const data = {};
  let phone = '';
  for (const field of sheet.fields || []) {
    const raw = field.key === 'phone'
      ? (input.phone ?? input.data?.phone)
      : (input.data?.[field.key] ?? input[field.key]);
    if (field.key === 'phone') {
      phone = normalizePhoneNumber(raw, input.defaultCountryCode || '91');
      if (!phone) throw new ErrorHandler(400, 'This phone number looks wrong. It needs at least 10 digits.');
      continue;
    }
    const result = coerceValue({ ...field, type: 'text' }, raw);
    if (!result.ok) throw new ErrorHandler(400, result.message);
    if (result.value !== undefined) data[field.key] = result.value;
  }
  return { phone, data, searchText: buildSearchText(phone, data) };
};

export const listSheets = ErrorWrapper(async (req, res) => {
  const sheets = await MasterSheet.find({ workspaceId: workspace(req) })
    .sort({ updatedAt: -1 })
    .limit(100)
    .lean();
  res.json({ success: true, data: { sheets } });
});

export const createSheet = ErrorWrapper(async (req, res) => {
  const name = cleanName(req.body?.name, 'Please give this list a name.');
  const fields = normalizeFields(req.body?.fields);
  if (fields.length > 100) throw new ErrorHandler(400, 'This list has too many details. Use 100 or fewer.');
  try {
    const sheet = await MasterSheet.create({
      workspaceId: workspace(req),
      name,
      description: cleanDescription(req.body?.description),
      fields,
      createdBy: req.user._id
    });
    res.status(201).json({ success: true, data: { sheet } });
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'You already have a list with this name.');
    throw error;
  }
});

export const getSheet = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  res.json({ success: true, data: { sheet } });
});

export const updateSheet = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  if (req.body?.name !== undefined) {
    sheet.name = cleanName(req.body.name, 'Please give this list a name.');
  }
  if (req.body?.description !== undefined) sheet.description = cleanDescription(req.body.description);
  try {
    await sheet.save();
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'You already have a list with this name.');
    throw error;
  }
  res.json({ success: true, data: { sheet } });
});

export const deleteSheet = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  await removeSheetMemberships(workspace(req), sheet._id);
  await MasterContact.deleteMany({ workspaceId: workspace(req), sheetId: sheet._id });
  await MasterSheet.deleteOne({ _id: sheet._id, workspaceId: workspace(req) });
  res.json({ success: true, data: { deleted: true } });
});

export const addField = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const label = String(req.body?.label || '').trim().slice(0, 80);
  if (!label) throw new ErrorHandler(400, 'Please name this detail.');
  if ((sheet.fields || []).some((field) => fieldLabelKey(field.label) === fieldLabelKey(label))) {
    throw new ErrorHandler(409, 'This detail already exists.');
  }
  if ((sheet.fields || []).length >= 100) throw new ErrorHandler(400, 'This list already has the maximum number of details.');
  const next = normalizeFields([...sheet.fields, { ...req.body, label, key: req.body?.key || sanitizeKey(label) }]);
  const added = next[next.length - 1];
  if (!added || added.key === 'phone') throw new ErrorHandler(400, 'This detail could not be added.');
  sheet.fields = next;
  await sheet.save();
  if (added.indexed) {
    await MasterContact.collection.createIndex(
      { workspaceId: 1, sheetId: 1, [`data.${added.key}`]: 1 },
      { background: true }
    ).catch(() => {});
  }
  res.status(201).json({ success: true, data: { sheet } });
});

export const updateField = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const field = sheet.fields.find((item) => item.key === req.params.key);
  if (!field) throw new ErrorHandler(404, 'Detail not found');
  if (req.body?.label !== undefined) {
    const label = String(req.body.label || '').trim().slice(0, 80);
    if (!label) throw new ErrorHandler(400, 'Please name this detail.');
    if ((sheet.fields || []).some((item) => item.key !== field.key && fieldLabelKey(item.label) === fieldLabelKey(label))) {
      throw new ErrorHandler(409, 'This detail already exists.');
    }
    field.label = label;
  }
  if (req.body?.required !== undefined) field.required = field.key === 'phone' ? true : Boolean(req.body.required);
  if (req.body?.indexed !== undefined) field.indexed = Boolean(req.body.indexed);
  if (req.body?.order !== undefined) field.order = Number(req.body.order) || 0;
  sheet.fields = normalizeFields(sheet.fields, { defaults: false });
  await sheet.save();
  if (field.indexed) {
    await MasterContact.collection.createIndex(
      { workspaceId: 1, sheetId: 1, [`data.${field.key}`]: 1 },
      { background: true }
    ).catch(() => {});
  }
  res.json({ success: true, data: { sheet } });
});

export const deleteField = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const field = sheet.fields.find((item) => item.key === req.params.key);
  if (!field) throw new ErrorHandler(404, 'Detail not found');
  if (field.key === 'phone') throw new ErrorHandler(400, 'The phone number detail cannot be removed.');
  sheet.fields = sheet.fields.filter((item) => item.key !== field.key);
  await sheet.save();
  await MasterContact.updateMany(
    { workspaceId: workspace(req), sheetId: sheet._id },
    { $unset: { [`data.${field.key}`]: 1 } }
  );
  res.json({ success: true, data: { sheet } });
});

export const reorderFields = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : [];
  if (!order.length) throw new ErrorHandler(400, 'Choose a new order first.');
  const byKey = fieldMap(sheet.fields);
  const next = [...new Set(order)].map((key) => byKey.get(key)).filter(Boolean);
  for (const field of sheet.fields) if (!next.includes(field)) next.push(field);
  sheet.fields = next.map((field, index) => ({ ...(typeof field.toObject === 'function' ? field.toObject() : field), order: index }));
  await sheet.save();
  res.json({ success: true, data: { sheet } });
});

export const listContacts = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const { page, limit, skip } = normalPage(req.query);
  const query = buildContactQuery(req, sheet);
  const sort = buildSort(req.query.sort, sheet.fields || []);
  const [items, total] = await Promise.all([
    MasterContact.find(query)
      .select('phone phoneRaw data source createdAt updatedAt')
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .lean(),
    MasterContact.countDocuments(query)
  ]);
  res.json({
    success: true,
    data: {
      items,
      fields: sheet.fields,
      total,
      page,
      limit,
      totalPages: Math.max(Math.ceil(total / limit), 1)
    }
  });
});

export const createContact = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const user = await User.findById(req.user._id).select('defaultCountryCode').lean();
  const values = contactValues(sheet, { ...req.body, defaultCountryCode: user?.defaultCountryCode || '91' });
  try {
    const contact = await MasterContact.create({
      workspaceId: workspace(req),
      sheetId: sheet._id,
      phone: values.phone,
      phoneRaw: String(req.body?.phone ?? '').trim(),
      data: values.data,
      searchText: values.searchText,
      source: 'manual'
    });
    await MasterSheet.updateOne({ _id: sheet._id }, { $inc: { contactCount: 1 } });
    res.status(201).json({ success: true, data: { contact } });
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'This phone number is already in this list.');
    throw error;
  }
});

export const updateContact = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Person not found');
  const contact = await MasterContact.findOne({ _id: req.params.id, workspaceId: workspace(req) });
  if (!contact) throw new ErrorHandler(404, 'Person not found');
  const sheet = await findSheet(req, contact.sheetId);
  const user = await User.findById(req.user._id).select('defaultCountryCode').lean();
  const values = contactValues(sheet, {
    ...req.body,
    phone: req.body?.phone ?? contact.phone,
    data: { ...contact.data, ...(req.body?.data || {}) },
    defaultCountryCode: user?.defaultCountryCode || '91'
  });
  const previousPhone = contact.phone;
  if (previousPhone !== values.phone) {
    const memberships = await MasterGroupMember.find({
      workspaceId: workspace(req),
      contactId: contact._id
    }).select('groupId').lean();
    const groupIds = memberships.map((member) => member.groupId).filter((id) => mongoose.isValidObjectId(id));
    if (groupIds.length) {
      const conflict = await MasterGroupMember.findOne({
        workspaceId: workspace(req),
        groupId: { $in: groupIds },
        phone: values.phone,
        contactId: { $ne: contact._id }
      }).select('_id').lean();
      if (conflict) {
        throw new ErrorHandler(409, 'That phone number is already used by someone else in this group.');
      }
    }
  }
  contact.phone = values.phone;
  contact.phoneRaw = String(req.body?.phone ?? contact.phoneRaw ?? '').trim();
  contact.data = values.data;
  contact.searchText = values.searchText;
  try {
    await contact.save();
    if (previousPhone !== contact.phone) {
      await MasterGroupMember.updateMany(
        { workspaceId: workspace(req), contactId: contact._id },
        { $set: { phone: contact.phone } }
      );
    }
    res.json({ success: true, data: { contact } });
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'This phone number is already in this list.');
    throw error;
  }
});

export const deleteContact = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Person not found');
  const contact = await MasterContact.findOne({ _id: req.params.id, workspaceId: workspace(req) });
  if (!contact) throw new ErrorHandler(404, 'Person not found');
  await removeContactMemberships(workspace(req), [contact._id]);
  await MasterContact.deleteOne({ _id: contact._id });
  await MasterSheet.updateOne(
    { _id: contact.sheetId, contactCount: { $gt: 0 } },
    { $inc: { contactCount: -1 } }
  );
  res.json({ success: true, data: { deleted: true } });
});

export const bulkDeleteContacts = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter((id) => mongoose.isValidObjectId(id)) : [];
  if (!ids.length) throw new ErrorHandler(400, 'Choose at least one person.');
  const owned = await MasterContact.find({
    workspaceId: workspace(req),
    sheetId: sheet._id,
    _id: { $in: ids }
  }).select('_id').lean();
  const ownedIds = owned.map((contact) => contact._id);
  if (!ownedIds.length) throw new ErrorHandler(400, 'Choose at least one person.');
  await removeContactMemberships(workspace(req), ownedIds);
  const result = await MasterContact.deleteMany({ workspaceId: workspace(req), sheetId: sheet._id, _id: { $in: ownedIds } });
  sheet.contactCount = Math.max(0, sheet.contactCount - (result.deletedCount || 0));
  await sheet.save();
  res.json({ success: true, data: { deleted: result.deletedCount || 0 } });
});

export const exportContacts = ErrorWrapper(async (req, res) => {
  const sheet = await findSheet(req, req.params.id);
  const query = buildContactQuery(req, sheet);
  const sort = buildSort(req.query.sort, sheet.fields || []);
  const fields = (sheet.fields || []).filter((field) => field.visible);
  const format = String(req.query.format || 'csv').toLowerCase();
  const safeName = sheet.name.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'contacts';

  if (format === 'xlsx') {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: false });
    const worksheet = workbook.addWorksheet('Contacts');
    worksheet.addRow(fields.map((field) => field.label)).commit();
    const cursor = MasterContact.find(query).select('phone data').sort(sort).lean().cursor();
    for await (const contact of cursor) {
      worksheet.addRow(fields.map((field) => field.key === 'phone'
        ? contact.phone
        : contact.data?.[field.key] ?? '')).commit();
    }
    await workbook.commit();
    return;
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.csv"`);
  res.write(toCsvLine(fields.map((field) => field.label)) + '\n');
  const cursor = MasterContact.find(query).select('phone data').sort(sort).lean().cursor();
  for await (const contact of cursor) {
    res.write(toCsvLine(fields.map((field) => field.key === 'phone'
      ? contact.phone
      : contact.data?.[field.key] ?? '')) + '\n');
  }
  res.end();
});
