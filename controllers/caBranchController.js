import mongoose from 'mongoose';
import CaBranch from '../models/CaBranch.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { auditCa } from '../services/caAudit.js';

const input = (body = {}) => {
  const name = String(body.name || '').trim().slice(0, 80);
  const code = String(body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 16);
  if (!name || !code) throw new ErrorHandler(400, 'Enter a branch name and short code');
  return { name, code };
};

export const listBranches = async (req, res) => {
  const branches = await CaBranch.find({ owner: req.caOwner }).sort({ active: -1, name: 1 }).lean();
  res.json({ success: true, data: { branches } });
};

export const createBranch = async (req, res) => {
  const values = input(req.body);
  if (await CaBranch.exists({ owner: req.caOwner, code: values.code })) throw new ErrorHandler(409, 'A branch already uses this code');
  const branch = await CaBranch.create({ owner: req.caOwner, ...values });
  await auditCa(req, 'branch.create', 'branch', branch._id, values);
  res.status(201).json({ success: true, data: { branch } });
};

export const updateBranch = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(400, 'Invalid branch ID');
  const branch = await CaBranch.findOne({ _id: req.params.id, owner: req.caOwner });
  if (!branch) throw new ErrorHandler(404, 'Branch not found');
  if (req.body?.name !== undefined || req.body?.code !== undefined) Object.assign(branch, input({ name: req.body.name ?? branch.name, code: req.body.code ?? branch.code }));
  if (req.body?.active !== undefined) branch.active = Boolean(req.body.active);
  try { await branch.save(); }
  catch (error) {
    if (error?.code === 11000) throw new ErrorHandler(409, 'A branch already uses this code');
    throw error;
  }
  await auditCa(req, 'branch.update', 'branch', branch._id, { name: branch.name, code: branch.code, active: branch.active });
  res.json({ success: true, data: { branch } });
};
