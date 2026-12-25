import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppAutomation from '../models/WhatsAppAutomation.js';

const scope = (req) => ({ workspaceId: req.workspaceId || req.user._id });
const fields = ['name', 'triggerType', 'triggerCondition', 'actionType', 'actionData', 'enabled'];
const shape = (item) => ({ ...item, id: String(item._id), trigger_type: item.triggerType, trigger_condition: item.triggerCondition, action_type: item.actionType, action_data: item.actionData, is_active: item.enabled });

export const listAutomations = ErrorWrapper(async (req, res) => {
  const items = await WhatsAppAutomation.find(scope(req)).sort({ updatedAt: -1 }).lean();
  res.json({ success: true, data: { automations: items.map(shape), items: items.map(shape) } });
});

export const createAutomation = ErrorWrapper(async (req, res) => {
  const name = String(req.body?.name || req.body?.title || '').trim();
  const triggerType = String(req.body?.triggerType || req.body?.trigger_type || '').trim();
  const actionType = String(req.body?.actionType || req.body?.action_type || '').trim();
  if (!name || !triggerType || !actionType) throw new ErrorHandler(400, 'Name, trigger, and action are required');
  const values = { name, triggerType, actionType, triggerCondition: req.body?.triggerCondition || req.body?.trigger_condition || {}, actionData: req.body?.actionData || req.body?.action_data || {}, enabled: req.body?.enabled ?? req.body?.is_active ?? true };
  try { const item = await WhatsAppAutomation.create({ ...scope(req), ...values }); res.status(201).json({ success: true, data: shape(item.toObject()) }); } catch (error) { if (error?.code === 11000) throw new ErrorHandler(409, 'An automation with that name already exists'); throw error; }
});

export const updateAutomation = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Automation not found');
  const values = Object.fromEntries(fields.filter((field) => req.body?.[field] !== undefined).map((field) => [field, req.body[field]]));
  if (req.body?.trigger_type !== undefined) values.triggerType = req.body.trigger_type;
  if (req.body?.action_type !== undefined) values.actionType = req.body.action_type;
  if (req.body?.trigger_condition !== undefined) values.triggerCondition = req.body.trigger_condition;
  if (req.body?.action_data !== undefined) values.actionData = req.body.action_data;
  if (req.body?.is_active !== undefined) values.enabled = req.body.is_active;
  const item = await WhatsAppAutomation.findOneAndUpdate({ ...scope(req), _id: req.params.id }, { $set: values }, { new: true, runValidators: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Automation not found');
  res.json({ success: true, data: shape(item) });
});

export const toggleAutomation = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Automation not found');
  const enabled = req.body?.enabled ?? req.body?.is_active;
  if (typeof enabled !== 'boolean') throw new ErrorHandler(400, 'Enabled must be boolean');
  const item = await WhatsAppAutomation.findOneAndUpdate({ ...scope(req), _id: req.params.id }, { $set: { enabled } }, { new: true }).lean();
  if (!item) throw new ErrorHandler(404, 'Automation not found');
  res.json({ success: true, data: shape(item) });
});

export const deleteAutomation = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Automation not found');
  const item = await WhatsAppAutomation.findOneAndDelete({ ...scope(req), _id: req.params.id }).lean();
  if (!item) throw new ErrorHandler(404, 'Automation not found');
  res.json({ success: true, data: { deleted: true, id: String(item._id) } });
});

export const listAutomationTemplates = ErrorWrapper(async (_req, res) => {
  res.json({ success: true, data: { templates: [
    { id: 'new_contact', name: 'Welcome message', triggerType: 'new_contact' },
    { id: 'incoming_message', name: 'Every incoming message', triggerType: 'incoming_message' },
    { id: 'keyword', name: 'Keyword match', triggerType: 'keyword' },
    { id: 'opt_out', name: 'Stop keywords', triggerType: 'opt_out' },
    { id: 'out_of_office', name: 'Out of office', triggerType: 'out_of_office' },
    { id: 'no_reply', name: 'No reply follow-up', triggerType: 'no_reply' },
  ] } });
});
