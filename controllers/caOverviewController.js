import mongoose from 'mongoose';
import CaAuditLog from '../models/CaAuditLog.js';
import CaClient from '../models/CaClient.js';
import CaLead from '../models/CaLead.js';
import CaTask from '../models/CaTask.js';

const startOfDay = (now) => {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
};

// Same rule as missingDocs(): received or verified documents count as present.
const missingDocsExpr = {
  $size: {
    $setDifference: [
      { $ifNull: ['$requiredDocs', []] },
      {
        $map: {
          input: {
            $filter: {
              input: { $ifNull: ['$receivedDocs', []] },
              as: 'doc',
              cond: { $in: ['$$doc.status', ['received', 'verified']] },
            },
          },
          as: 'doc',
          in: '$$doc.docType',
        },
      },
    ],
  },
};

const serializeDueTask = (task) => ({
  _id: task._id,
  title: task.title,
  priority: task.priority,
  status: task.status,
  dueAt: task.dueAt || null,
  client: task.client?._id ? { _id: task.client._id, name: task.client.name } : null,
  assignee: task.assignee?._id ? { _id: task.assignee._id, name: task.assignee.name } : null,
});

const serializeNewLead = (lead) => ({
  _id: lead._id,
  name: lead.name,
  phone: lead.phone,
  business: lead.business || '',
  source: lead.source,
  followUpAt: lead.followUpAt || null,
  createdAt: lead.createdAt,
});

const serializeActivity = (entry) => ({
  _id: entry._id,
  actorName: entry.actorName || 'system',
  action: entry.action,
  entity: entry.entity || '',
  entityId: entry.entityId || '',
  createdAt: entry.createdAt,
  metadata: entry.metadata || {},
});

export const getOverview = async (req, res) => {
  const now = new Date();
  const dayStart = startOfDay(now);
  const tomorrow = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  const owner = new mongoose.Types.ObjectId(String(req.caOwner));
  const clientScope = { owner, archivedAt: null, ...req.caClientScope };
  const leadScope = { owner, archivedAt: null, ...req.caBranchScope };
  const taskScope = { owner, archivedAt: null, ...req.caBranchScope };
  if (req.caRole === 'employee' && !req.caPermissions?.includes('leads.read_all')) leadScope.assignedEmployeeId = req.user._id;
  if (req.caRole === 'employee' && !req.caPermissions?.includes('tasks.read_all')) taskScope.assignee = req.user._id;

  const activityFilter = { owner };
  if (req.caRole === 'employee' && !req.caPermissions?.includes('clients.read_all')) {
    const clientIds = await CaClient.find(clientScope).distinct('_id');
    activityFilter.$or = [
      { actor: req.user._id },
      { entity: 'client', entityId: { $in: clientIds.map(String) } },
    ];
  }

  const [
    clientsTotal,
    clientsNew,
    pendingSummary,
    leadsNew,
    leadsTotal,
    leadsConverted,
    leadsFollowUpDue,
    tasksOpen,
    tasksOverdue,
    tasksDueToday,
    dueTaskRows,
    newLeadRows,
    activityRows,
  ] = await Promise.all([
    CaClient.countDocuments(clientScope),
    CaClient.countDocuments({ ...clientScope, createdAt: { $gte: weekAgo } }),
    CaClient.aggregate([
      { $match: clientScope },
      { $project: { missing: missingDocsExpr } },
      { $match: { missing: { $gt: 0 } } },
      { $group: { _id: null, clients: { $sum: 1 }, docs: { $sum: '$missing' } } },
    ]),
    CaLead.countDocuments({ ...leadScope, status: 'new' }),
    CaLead.countDocuments(leadScope),
    CaLead.countDocuments({ ...leadScope, status: 'converted' }),
    CaLead.countDocuments({
      ...leadScope,
      status: { $nin: ['converted', 'lost'] },
      followUpAt: { $ne: null, $lt: tomorrow },
    }),
    CaTask.countDocuments({ ...taskScope, status: { $in: ['open', 'in_progress'] } }),
    CaTask.countDocuments({ ...taskScope, status: { $ne: 'done' }, dueAt: { $ne: null, $lt: now } }),
    CaTask.countDocuments({ ...taskScope, status: { $ne: 'done' }, dueAt: { $gte: now, $lt: tomorrow } }),
    CaTask.find({ ...taskScope, status: { $ne: 'done' }, dueAt: { $ne: null, $lt: new Date(dayStart.getTime() + 7 * 24 * 60 * 60 * 1000) } })
      .sort({ dueAt: 1 })
      .limit(6)
      .populate('client', 'name')
      .populate('assignee', 'name')
      .lean(),
    CaLead.find({ ...leadScope, status: 'new' }).sort({ createdAt: -1 }).limit(5).lean(),
    CaAuditLog.find(activityFilter).sort({ createdAt: -1 }).limit(8).lean(),
  ]);

  const pending = pendingSummary[0] || { clients: 0, docs: 0 };

  res.json({
    success: true,
    data: {
      clients: { total: clientsTotal, newThisWeek: clientsNew },
      leads: {
        new: leadsNew,
        total: leadsTotal,
        converted: leadsConverted,
        conversionRate: leadsTotal ? Math.round((leadsConverted / leadsTotal) * 1000) / 10 : 0,
        followUpDue: leadsFollowUpDue,
      },
      documents: { pendingClients: pending.clients, pendingDocs: pending.docs },
      tasks: { open: tasksOpen, overdue: tasksOverdue, dueToday: tasksDueToday },
      dueTasks: dueTaskRows.map(serializeDueTask),
      newLeads: newLeadRows.map(serializeNewLead),
      recentActivity: activityRows.map(serializeActivity),
    },
  });
};
