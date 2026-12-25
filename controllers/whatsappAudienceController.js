import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppGroup from '../models/WhatsAppGroup.js';
import WhatsAppTag from '../models/WhatsAppTag.js';
import XLSX from 'xlsx';
import WhatsAppCampaign from '../models/WhatsAppCampaign.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import { whatsappCampaignQueue } from '../config/queue.js';
import { normalizePhoneNumber } from '../utils/phone.js';

const owner = (req) => ({ workspaceId: req.workspaceId || req.user._id });
const ids = (values) => Array.isArray(values) && values.every((value) => mongoose.isValidObjectId(value));
const memberValues = (body = {}) => { const source = body.memberIds ?? body.members ?? body.contacts ?? body.memberWaIds ?? []; if (!Array.isArray(source)) throw new ErrorHandler(400, 'Members must be an array'); return [...new Set(source.map((member) => String(typeof member === 'object' ? member._id || member.id || member.memberId || member.memberWaId || member.wa_id || member.phone : member || '').trim()).filter(Boolean))]; };
const resolveMembers = async (req, values) => { const objectIds = values.filter((value) => mongoose.isValidObjectId(value)); const phones = values.filter((value) => !mongoose.isValidObjectId(value)).map((value) => { const normalized = value.replace(/[\s().-]/g, ''); return normalized.startsWith('+') ? normalized : `+${normalized}`; }); if (phones.some((value) => !/^\+[1-9]\d{7,14}$/.test(value)) || (!objectIds.length && !phones.length)) throw new ErrorHandler(400, 'Member IDs are invalid'); const contacts = await WhatsAppContact.find({ ...owner(req), $or: [{ _id: { $in: objectIds } }, { phone: { $in: phones } }] }).select('_id phone').lean(); const resolvedIds = new Set(contacts.map((contact) => String(contact._id))); const resolvedPhones = new Set(contacts.map((contact) => contact.phone)); if (objectIds.some((id) => !resolvedIds.has(id)) || phones.some((phone) => !resolvedPhones.has(phone))) throw new ErrorHandler(400, 'One or more contacts do not belong to this workspace'); return contacts; };

const pageArgs = (req) => { const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1); const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100); return { page, limit, skip: (page - 1) * limit }; };
export const listGroups = ErrorWrapper(async (req, res) => { const { page, limit, skip } = pageArgs(req); const filter = owner(req); const [groups, total] = await Promise.all([WhatsAppGroup.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(), WhatsAppGroup.countDocuments(filter)]); res.json({ success: true, data: { groups: groups.map((group) => ({ ...group, memberCount: group.members.length })), total, page, totalPages: Math.ceil(total / limit) } }); });
export const createGroup = ErrorWrapper(async (req, res) => {
  const name = String(req.body?.name || '').trim(); if (!name) throw new ErrorHandler(400, 'Group name is required');
  const description = String(req.body?.description || '').trim();
  const values = memberValues(req.body);
  const contacts = values.length ? await resolveMembers(req, values) : [];
  try { const group = await WhatsAppGroup.create({ ...owner(req), name, description, members: contacts.map((contact) => ({ memberId: contact._id, phone: contact.phone })) }); res.status(201).json({ success: true, data: group }); } catch (error) { if (error?.code === 11000) throw new ErrorHandler(409, 'A group with this name already exists'); throw error; }
});
export const createGroupFromFilters = ErrorWrapper(async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const filters = req.body?.filters;
  if (!name) throw new ErrorHandler(400, 'Group name is required');
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new ErrorHandler(400, 'Filters object is required');
  const query = owner(req);
  const and = [];
  if (Array.isArray(filters.members) && filters.members.length) {
    const values = filters.members.map(String).filter((value) => mongoose.isValidObjectId(value));
    and.push({ _id: { $in: values } });
  }
  if (filters.assigned_to || filters.assignedTo) {
    const assignedTo = String(filters.assigned_to || filters.assignedTo);
    if (assignedTo !== 'unassigned' && !mongoose.isValidObjectId(assignedTo)) throw new ErrorHandler(400, 'Assigned user filter is invalid');
    const conversations = await WhatsAppConversation.find({ ...owner(req), assignedTo: assignedTo === 'unassigned' ? null : assignedTo }).select('contactId').lean();
    and.push({ _id: { $in: conversations.map((conversation) => conversation.contactId) } });
  }
  for (const field of ['status', 'source']) if (filters[field]) query[field] = String(filters[field]);
  if (Array.isArray(filters.tags) && filters.tags.length) query.tags = { $in: filters.tags.map(String) };
  if (filters.search) {
    const escaped = String(filters.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'i');
    query.$or = [{ name: regex }, { email: regex }, { phone: regex }];
  }
  if (and.length) query.$and = and;
  const contacts = await WhatsAppContact.find(query).select('_id phone').limit(10000).lean();
  const group = await WhatsAppGroup.create({ ...owner(req), name, members: contacts.map((contact) => ({ memberId: contact._id, phone: contact.phone })) });
  res.status(201).json({ success: true, data: group, memberCount: contacts.length });
});
export const getGroup = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found'); const group = await WhatsAppGroup.findOne({ ...owner(req), _id: req.params.id }).populate('members.memberId').lean(); if (!group) throw new ErrorHandler(404, 'Group not found'); res.json({ success: true, data: group }); });
export const updateGroup = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found'); const name = String(req.body?.name || '').trim(); if (!name) throw new ErrorHandler(400, 'Group name is required'); const update = { name }; if (req.body?.description !== undefined) update.description = String(req.body.description || '').trim(); const group = await WhatsAppGroup.findOneAndUpdate({ ...owner(req), _id: req.params.id }, { $set: update }, { new: true, runValidators: true }).lean(); if (!group) throw new ErrorHandler(404, 'Group not found'); res.json({ success: true, data: group }); });
export const deleteGroup = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found'); const group = await WhatsAppGroup.findOneAndDelete({ ...owner(req), _id: req.params.id }).lean(); if (!group) throw new ErrorHandler(404, 'Group not found'); res.json({ success: true, data: { deleted: true, id: String(group._id) } }); });
export const addGroupMembers = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found'); const contacts = await resolveMembers(req, memberValues(req.body)); const group = await WhatsAppGroup.findOneAndUpdate({ ...owner(req), _id: req.params.id }, { $addToSet: { members: { $each: contacts.map((contact) => ({ memberId: contact._id, phone: contact.phone })) } } }, { new: true }).lean(); if (!group) throw new ErrorHandler(404, 'Group not found'); res.json({ success: true, data: group }); });
export const removeGroupMembers = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found'); const source = req.body?.memberIds ?? req.body?.memberWaIds ?? req.body?.members ?? []; if (!Array.isArray(source)) throw new ErrorHandler(400, 'Members must be an array'); const values = source.map((member) => String(member && typeof member === 'object' ? member._id || member.id || member.memberId || member.memberWaId || member.wa_id || member.phone : member || '').trim()); if (!values.length || values.some((value) => !value)) throw new ErrorHandler(400, 'Member IDs are invalid'); const memberIds = [...new Set(values.filter((value) => mongoose.isValidObjectId(value)))]; const phones = [...new Set(values.filter((value) => !mongoose.isValidObjectId(value)).map((value) => { const normalized = value.replace(/[\s().-]/g, ''); return normalized.startsWith('+') ? normalized : `+${normalized}`; }))]; if (phones.some((value) => !/^\+[1-9]\d{7,14}$/.test(value))) throw new ErrorHandler(400, 'Member IDs are invalid'); const group = await WhatsAppGroup.findOneAndUpdate({ ...owner(req), _id: req.params.id }, { $pull: { members: { $or: [{ memberId: { $in: memberIds } }, { phone: { $in: phones } }] } } }, { new: true }).lean(); if (!group) throw new ErrorHandler(404, 'Group not found'); res.json({ success: true, data: group }); });

export const bulkImportGroupMembers = ErrorWrapper(async (req, res) => {
  if (!req.file) throw new ErrorHandler(400, 'No file uploaded');
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found');
  const group = await WhatsAppGroup.findOne({ ...owner(req), _id: req.params.id });
  if (!group) throw new ErrorHandler(404, 'Group not found');
  let rows;
  try { const workbook = XLSX.read(req.file.buffer, { type: 'buffer' }); rows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { defval: '' }); } catch (error) { throw new ErrorHandler(400, `Error parsing file: ${error.message}`); }
  const existing = new Set(group.members.flatMap((member) => [member.memberId, member.phone].filter(Boolean).map(String)));
  const membersToAdd = [];
  let addedCount = 0;
  for (const row of rows) {
    const phone = normalizePhoneNumber(row.phone ?? row.mobile ?? row.whatsapp ?? row.Phone ?? row.Mobile ?? row['Mobile Number']);
    if (!phone) continue;
    const contact = await WhatsAppContact.findOneAndUpdate({ ...owner(req), phone }, { $setOnInsert: { workspaceId: owner(req).workspaceId, phone, name: String(row.name ?? row.Name ?? '').trim() } }, { upsert: true, new: true, setDefaultsOnInsert: true }).select('_id phone').lean();
    if (!existing.has(String(contact._id)) && !existing.has(contact.phone)) { const member = { memberId: contact._id, phone: contact.phone }; membersToAdd.push(member); existing.add(String(contact._id)); existing.add(contact.phone); addedCount += 1; }
  }
  if (membersToAdd.length) await WhatsAppGroup.updateOne({ ...owner(req), _id: req.params.id }, { $addToSet: { members: { $each: membersToAdd } } });
  res.json({ success: true, data: { addedCount } });
});

export const broadcastToGroup = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Group not found');
  const group = await WhatsAppGroup.findOne({ ...owner(req), _id: req.params.id }).lean();
  if (!group) throw new ErrorHandler(404, 'Group not found');
  const connection = await WhatsAppConnection.findOne({ ...owner(req), status: 'connected' }).lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  const message = String(req.body?.messageBody || req.body?.message || '').trim();
  if (!message) throw new ErrorHandler(400, 'Message body is required');
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim().slice(0, 200);
  if (idempotencyKey) { const existing = await WhatsAppCampaign.findOne({ ...owner(req), idempotencyKey }).lean(); if (existing) return res.status(200).json({ success: true, data: { campaignId: existing._id, status: existing.status }, duplicate: true }); }
  let campaign;
  try {
    campaign = await WhatsAppCampaign.create({ ...owner(req), createdBy: req.user._id, ...(idempotencyKey ? { idempotencyKey } : {}), name: String(req.body?.name || `Group broadcast - ${group.name}`).trim(), whatsappPhoneNumberId: connection.phoneNumberId, message_type: 'text', message, contactLists: [group._id], status: 'Queued' });
  } catch (error) {
    if (error?.code !== 11000 || !idempotencyKey) throw error;
    campaign = await WhatsAppCampaign.findOne({ ...owner(req), idempotencyKey }).lean();
    if (!campaign) throw error;
    return res.status(200).json({ success: true, data: { campaignId: campaign._id, status: campaign.status }, duplicate: true });
  }
  try {
    await whatsappCampaignQueue.add('sendCampaign', { campaignId: campaign._id.toString(), workspaceId: (req.workspaceId || req.user._id).toString() }, { jobId: `whatsapp-group-${campaign._id}` });
  } catch (error) {
    await WhatsAppCampaign.updateOne({ _id: campaign._id, workspaceId: req.workspaceId || req.user._id }, { $set: { status: 'Failed', lastError: error.message, lastErrorAt: new Date() } });
    throw error;
  }
  res.status(202).json({ success: true, data: { campaignId: campaign._id, status: campaign.status } });
});

export const listTags = ErrorWrapper(async (req, res) => { const { page, limit, skip } = pageArgs(req); const filter = owner(req); const [tags, total] = await Promise.all([WhatsAppTag.find(filter).sort({ name: 1 }).skip(skip).limit(limit).lean(), WhatsAppTag.countDocuments(filter)]); res.json({ success: true, data: { tags, total, page, totalPages: Math.ceil(total / limit) } }); });
export const createTag = ErrorWrapper(async (req, res) => { const name = String(req.body?.name || '').trim(); if (!name) throw new ErrorHandler(400, 'Tag name is required'); try { const tag = await WhatsAppTag.create({ ...owner(req), name, color: req.body?.color || '#64748b' }); res.status(201).json({ success: true, data: tag }); } catch (error) { if (error?.code === 11000) throw new ErrorHandler(409, 'A tag with this name already exists'); throw error; } });
export const updateTag = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Tag not found'); const name = String(req.body?.name || '').trim(); if (!name) throw new ErrorHandler(400, 'Tag name is required'); const current = await WhatsAppTag.findOne({ ...owner(req), _id: req.params.id }).lean(); if (!current) throw new ErrorHandler(404, 'Tag not found'); const tag = await WhatsAppTag.findOneAndUpdate({ ...owner(req), _id: req.params.id }, { $set: { name, ...(req.body?.color ? { color: req.body.color } : {}) } }, { new: true, runValidators: true }).lean(); if (current.name !== name) await WhatsAppContact.updateMany({ ...owner(req), tags: current.name }, [{ $set: { tags: { $map: { input: '$tags', as: 'tag', in: { $cond: [{ $eq: ['$$tag', current.name] }, name, '$$tag'] } } } } }]); res.json({ success: true, data: tag }); });
export const deleteTag = ErrorWrapper(async (req, res) => { if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Tag not found'); const tag = await WhatsAppTag.findOneAndDelete({ ...owner(req), _id: req.params.id }).lean(); if (!tag) throw new ErrorHandler(404, 'Tag not found'); await WhatsAppContact.updateMany(owner(req), { $pull: { tags: tag.name } }); res.json({ success: true, data: { deleted: true, id: String(tag._id) } }); });
export const syncTags = ErrorWrapper(async (req, res) => {
  const names = await WhatsAppContact.distinct('tags', owner(req));
  let synced = 0;
  for (const name of names.filter((value) => String(value).trim())) {
    await WhatsAppTag.updateOne({ ...owner(req), name: String(name).trim() }, { $setOnInsert: { color: '#64748b' } }, { upsert: true });
    synced += 1;
  }
  res.json({ success: true, data: { total: names.length, synced } });
});
