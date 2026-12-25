import mongoose from 'mongoose';
import CaCustomRole, { CA_CUSTOM_PERMISSIONS } from '../models/CaCustomRole.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';

const normalize = (body = {}) => {
  const name = String(body.name || '').trim().slice(0, 60);
  const description = String(body.description || '').trim().slice(0, 240);
  const permissions = Array.isArray(body.permissions) ? [...new Set(body.permissions.map(String))] : [];
  const approvalLimitPaise = body.approvalLimitPaise === '' || body.approvalLimitPaise === null || body.approvalLimitPaise === undefined ? null : Number(body.approvalLimitPaise);
  if (!name) throw new ErrorHandler(400, 'Custom role name is required');
  if (permissions.some((permission) => !CA_CUSTOM_PERMISSIONS.includes(permission))) throw new ErrorHandler(400, 'Choose supported custom role permissions');
  if (approvalLimitPaise !== null && (!Number.isSafeInteger(approvalLimitPaise) || approvalLimitPaise < 0)) throw new ErrorHandler(400, 'Invoice approval limit must be a non-negative amount in paise');
  return { name, description, permissions, approvalLimitPaise };
};

export const listCustomRoles = async (req, res) => {
  const roles = await CaCustomRole.find({ owner: req.caOwner }).sort({ name: 1 }).lean();
  res.json({ success: true, data: { roles, permissions: CA_CUSTOM_PERMISSIONS } });
};
export const createCustomRole = async (req, res) => {
  const role = await CaCustomRole.create({ owner: req.caOwner, ...normalize(req.body) });
  await auditCa(req, 'role.create', 'role', role._id, { name: role.name, permissions: role.permissions });
  res.status(201).json({ success: true, data: { role } });
};
export const updateCustomRole = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid custom role ID');
  const role = await CaCustomRole.findOneAndUpdate({ _id: req.params.id, owner: req.caOwner }, { $set: normalize(req.body) }, { new: true, runValidators: true });
  if (!role) throw new ErrorHandler(404, 'Custom role not found');
  await auditCa(req, 'role.update', 'role', role._id, { name: role.name, permissions: role.permissions });
  res.json({ success: true, data: { role } });
};
export const deactivateCustomRole = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid custom role ID');
  const role = await CaCustomRole.findOneAndUpdate({ _id: req.params.id, owner: req.caOwner }, { $set: { active: false } }, { new: true });
  if (!role) throw new ErrorHandler(404, 'Custom role not found');
  await auditCa(req, 'role.deactivate', 'role', role._id, { name: role.name });
  res.json({ success: true, data: { role } });
};
