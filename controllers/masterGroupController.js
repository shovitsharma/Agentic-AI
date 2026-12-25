import mongoose from 'mongoose';
import ExcelJS from 'exceljs';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import MasterGroup from '../models/MasterGroup.js';
import MasterGroupMember from '../models/MasterGroupMember.js';
import MasterContact from '../models/MasterContact.js';
import MasterSheet from '../models/MasterSheet.js';
import { addContactsToGroup, recomputeGroupCount } from '../services/masterDataService.js';
import { toCsvLine } from '../utils/masterDataFields.js';

const workspace = (req) => req.workspaceId || req.user._id;
const cleanName = (value, emptyMessage) => {
  const name = String(value || '').trim();
  if (!name) throw new ErrorHandler(400, emptyMessage);
  if (name.length > 120) throw new ErrorHandler(400, 'This name is too long. Use 120 letters or fewer.');
  return name;
};
const cleanDescription = (value) => String(value || '').trim().slice(0, 300);

const findGroup = async (req, id = req.params.id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(404, 'Group not found');
  const group = await MasterGroup.findOne({ _id: id, workspaceId: workspace(req) });
  if (!group) throw new ErrorHandler(404, 'Group not found');
  return group;
};

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const pageArgs = (query) => {
  const page = Math.max(Number.parseInt(query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(query.limit, 10) || 50, 1), 200);
  return { page, limit, skip: (page - 1) * limit };
};

export const listGroups = ErrorWrapper(async (req, res) => {
  const groups = await MasterGroup.find({ workspaceId: workspace(req) })
    .sort({ updatedAt: -1 })
    .limit(100)
    .lean();
  res.json({ success: true, data: { groups } });
});

export const createGroup = ErrorWrapper(async (req, res) => {
  const name = cleanName(req.body?.name, 'Please give this group a name.');
  try {
    const group = await MasterGroup.create({
      workspaceId: workspace(req),
      name,
      description: cleanDescription(req.body?.description),
      createdBy: req.user._id
    });
    res.status(201).json({ success: true, data: { group } });
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'You already have a group with this name.');
    throw error;
  }
});

export const getGroup = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  res.json({ success: true, data: { group } });
});

export const updateGroup = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  if (req.body?.name !== undefined) {
    group.name = cleanName(req.body.name, 'Please give this group a name.');
  }
  if (req.body?.description !== undefined) group.description = cleanDescription(req.body.description);
  try {
    await group.save();
  } catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'You already have a group with this name.');
    throw error;
  }
  res.json({ success: true, data: { group } });
});

export const deleteGroup = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  await MasterGroupMember.deleteMany({ workspaceId: workspace(req), groupId: group._id });
  await MasterGroup.deleteOne({ _id: group._id, workspaceId: workspace(req) });
  res.json({ success: true, data: { deleted: true } });
});

export const listMembers = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  const { page, limit, skip } = pageArgs(req.query);
  const query = { workspaceId: workspace(req), groupId: group._id };
  const [members, total] = await Promise.all([
    MasterGroupMember.find(query).sort({ _id: 1 }).skip(skip).limit(limit).lean(),
    MasterGroupMember.countDocuments(query)
  ]);
  const contactIds = members.map((member) => member.contactId).filter((id) => mongoose.isValidObjectId(id));
  const contacts = await MasterContact.find({
    workspaceId: workspace(req),
    _id: { $in: contactIds }
  }).select('phone data sheetId').lean();
  const byId = new Map(contacts.map((contact) => [String(contact._id), contact]));

  const sheetIds = (await MasterGroupMember.distinct('sheetId', {
    workspaceId: workspace(req),
    groupId: group._id
  }))
    .map((id) => String(id || ''))
    .filter((id) => mongoose.isValidObjectId(id));
  const sheets = await MasterSheet.find({
    workspaceId: workspace(req),
    _id: { $in: sheetIds }
  }).select('name fields').sort({ createdAt: 1, _id: 1 }).lean();
  const sheetNames = new Map(sheets.map((sheet) => [String(sheet._id), sheet.name]));

  const fieldByKey = new Map();
  for (const sheet of sheets) {
    for (const field of sheet.fields || []) {
      if (field.visible === false || fieldByKey.has(field.key)) continue;
      fieldByKey.set(field.key, { key: field.key, label: field.label, type: field.type || 'text' });
    }
  }
  if (!fieldByKey.has('phone')) fieldByKey.set('phone', { key: 'phone', label: 'Phone', type: 'phone' });
  const rank = (key) => key === 'phone' ? 0 : key === 'name' ? 1 : key === 'email' ? 2 : 3;
  const fields = [...fieldByKey.values()].sort((left, right) => rank(left.key) - rank(right.key));

  const items = members.map((member) => {
    const contact = byId.get(String(member.contactId));
    return {
      _id: member._id,
      contactId: member.contactId,
      sheetId: member.sheetId,
      sheetName: sheetNames.get(String(member.sheetId)) || '',
      phone: member.phone,
      data: contact?.data || {}
    };
  });
  res.json({
    success: true,
    data: {
      items,
      fields,
      total,
      page,
      limit,
      totalPages: Math.max(Math.ceil(total / limit), 1),
      group
    }
  });
});

const contactsFromSheet = async (req, sheetId, contactIds, allMatching, q) => {
  if (!mongoose.isValidObjectId(sheetId)) throw new ErrorHandler(404, 'List not found');
  const sheet = await MasterSheet.findOne({ _id: sheetId, workspaceId: workspace(req) });
  if (!sheet) throw new ErrorHandler(404, 'List not found');
  if (!allMatching) {
    const ids = Array.isArray(contactIds) ? contactIds.filter((id) => mongoose.isValidObjectId(id)) : [];
    if (!ids.length) return [];
    return MasterContact.find({ workspaceId: workspace(req), sheetId: sheet._id, _id: { $in: ids } })
      .select('_id sheetId phone').lean();
  }
  const query = { workspaceId: workspace(req), sheetId: sheet._id };
  if (q) {
    const regex = new RegExp(escapeRegex(q), 'i');
    query.$or = [{ phone: regex }, { searchText: regex }];
  }
  return MasterContact.find(query).select('_id sheetId phone').limit(100000).lean();
};

export const addMembers = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  const allMatching = req.body?.allMatching === true || req.body?.allMatching === 'true';
  const contacts = await contactsFromSheet(
    req,
    req.body?.sheetId,
    req.body?.contactIds,
    allMatching,
    String(req.body?.q || '').trim()
  );
  if (!contacts.length) throw new ErrorHandler(400, 'No people were selected.');
  const added = await addContactsToGroup({
    workspaceId: workspace(req),
    groupId: group._id,
    contacts,
    addedBy: req.user._id
  });
  if (group.source === 'manual') group.source = 'sheet';
  group.memberCount = await MasterGroupMember.countDocuments({ workspaceId: workspace(req), groupId: group._id });
  await group.save();
  res.json({ success: true, data: { added, group } });
});

export const removeMembers = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  const contactIds = Array.isArray(req.body?.contactIds)
    ? req.body.contactIds.filter((id) => mongoose.isValidObjectId(id))
    : [];
  const phones = Array.isArray(req.body?.phones) ? req.body.phones.map(String) : [];
  if (!contactIds.length && !phones.length) throw new ErrorHandler(400, 'Choose at least one person.');
  const query = { workspaceId: workspace(req), groupId: group._id };
  if (contactIds.length) query.contactId = { $in: contactIds };
  else query.phone = { $in: phones };
  const result = await MasterGroupMember.deleteMany(query);
  group.memberCount = await recomputeGroupCount(workspace(req), group._id);
  res.json({ success: true, data: { removed: result.deletedCount || 0, group } });
});

export const exportMembers = ErrorWrapper(async (req, res) => {
  const group = await findGroup(req);
  const format = String(req.query.format || 'csv').toLowerCase();
  const memberships = await MasterGroupMember.find({ workspaceId: workspace(req), groupId: group._id })
    .select('contactId phone sheetId').lean();
  const contactIds = memberships.map((member) => member.contactId).filter((id) => mongoose.isValidObjectId(id));
  const contacts = await MasterContact.find({
    workspaceId: workspace(req),
    _id: { $in: contactIds }
  }).select('phone data').lean();
  const byId = new Map(contacts.map((contact) => [String(contact._id), contact]));

  const sheetIds = [...new Set(memberships.map((member) => String(member.sheetId || '')).filter((id) => mongoose.isValidObjectId(id)))];
  const sheets = await MasterSheet.find({
    workspaceId: workspace(req),
    _id: { $in: sheetIds }
  }).select('fields').lean();
  const labelByKey = new Map();
  for (const sheet of sheets) {
    for (const field of sheet.fields || []) {
      if (!labelByKey.has(field.key)) labelByKey.set(field.key, field.label);
    }
  }

  const fieldByKey = new Map([
    ['phone', { key: 'phone', label: 'Phone' }],
    ['name', { key: 'name', label: labelByKey.get('name') || 'Name' }],
    ['email', { key: 'email', label: labelByKey.get('email') || 'Email' }]
  ]);
  for (const contact of contacts) {
    for (const key of Object.keys(contact.data || {})) {
      if (!fieldByKey.has(key)) {
        fieldByKey.set(key, { key, label: labelByKey.get(key) || key.replace(/_/g, ' ') });
      }
    }
  }
  const fields = [...fieldByKey.values()];
  const safeName = group.name.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'group';

  const rows = memberships.map((member) => {
    const contact = byId.get(String(member.contactId));
    return fields.map((field) => field.key === 'phone' ? member.phone : contact?.data?.[field.key] ?? '');
  });

  if (format === 'xlsx') {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.xlsx"`);
    const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: false });
    const worksheet = workbook.addWorksheet('Group');
    worksheet.addRow(fields.map((field) => field.label)).commit();
    for (const row of rows) worksheet.addRow(row).commit();
    await workbook.commit();
    return;
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}.csv"`);
  res.write(toCsvLine(fields.map((field) => field.label)) + '\n');
  for (const row of rows) res.write(toCsvLine(row) + '\n');
  res.end();
});
