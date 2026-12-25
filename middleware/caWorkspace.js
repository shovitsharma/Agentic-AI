import { ErrorHandler } from '../errors/ErrorHandler.js';
import CaClient from '../models/CaClient.js';
import CaBranch from '../models/CaBranch.js';
import CaCustomRole from '../models/CaCustomRole.js';

// All CA data belongs to the workspace owner. Staff accounts see the same
// records because every query is scoped to the owner id, never the login id.
export default async function caWorkspace(req, _res, next) {
  req.caOwner = req.user.workspaceId || req.user._id;
  const isOwner = String(req.user._id) === String(req.caOwner);
  const stored = String(req.user.caRole || 'employee');
  req.caRole = isOwner ? 'admin' : (stored === 'admin' || stored === 'manager' ? stored : 'employee');
  try {
    const assigned = req.caRole === 'employee' ? { assignedEmployeeId: req.user._id } : {};
    req.caPermissions = [];
    if (req.caRole === 'employee' && req.user.caCustomRoleId) {
      const customRole = await CaCustomRole.findOne({ _id: req.user.caCustomRoleId, owner: req.caOwner, active: true }).select('permissions approvalLimitPaise name').lean();
      if (customRole) { req.caPermissions = customRole.permissions || []; req.caCustomRole = customRole; }
    }
    if (req.caPermissions.includes('clients.read_all')) delete assigned.assignedEmployeeId;
    const branchIds = [req.user.caBranchId, ...(req.user.caAllowedBranchIds || [])].filter(Boolean);
    const branchCount = req.caRole === 'admin' ? 0 : await CaBranch.countDocuments({ owner: req.caOwner, active: true });
    req.caBranchScope = req.caRole === 'admin' || !branchCount ? {} : { branchId: { $in: branchIds } };
    req.caClientScope = { ...assigned, ...req.caBranchScope };
    req.caScopedClientIds = req.caRole === 'admin' || !branchIds.length
      ? (branchCount ? [] : null)
      : await CaClient.find({ owner: req.caOwner, ...req.caClientScope }).distinct('_id');
    next();
  } catch (error) { next(error); }
}

export const requireCaAdmin = (req, _res, next) => {
  if (req.caRole !== 'admin') throw new ErrorHandler(403, 'Only a CA workspace admin can do this');
  next();
};

export const requireCaManager = (req, _res, next) => {
  if (req.caRole !== 'admin' && req.caRole !== 'manager' && !req.caPermissions?.includes('finance.manage')) throw new ErrorHandler(403, 'Only an authorised CA workspace member can do this');
  next();
};

export const requireCaPermission = (permission) => (req, _res, next) => {
  if (req.caRole === 'admin' || req.caRole === 'manager' || req.caPermissions?.includes(permission)) return next();
  throw new ErrorHandler(403, 'You do not have permission to access this report');
};
