import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CaDeadline from '../models/CaDeadline.js';
import CaTask from '../models/CaTask.js';
import CaNotification from '../models/CaNotification.js';
import CaSettings from '../models/CaSettings.js';
import CaNotificationPreference from '../models/CaNotificationPreference.js';
import {
  DEFAULT_SERVICE_FILING_SCHEDULES,
  SEED_RULES,
  periodsForRule,
  dueDateForPeriod,
} from '../services/caCompliance.js';
import { buildDeadlineDocs, generateDeadlines } from '../services/caDeadlines.js';
import { scanAndCreateFilingTasks } from '../services/caTasks.js';

test('DEFAULT_SERVICE_FILING_SCHEDULES has standard statutory filing dates for GST and ITR', () => {
  const gst = DEFAULT_SERVICE_FILING_SCHEDULES['GST Return'];
  assert.ok(gst, 'GST Return schedule exists');
  assert.equal(gst.defaultGstr1Day, 11, 'GSTR-1 default is 11th of month');
  assert.equal(gst.defaultGstr3bDay, 20, 'GSTR-3B default is 20th of month');

  const monthlyScheme = gst.schemes.find((s) => s.key === 'monthly');
  assert.ok(monthlyScheme, 'Monthly regular scheme exists');
  assert.ok(monthlyScheme.rules.includes('GSTR-1 monthly statement'));
  assert.ok(monthlyScheme.rules.includes('GSTR-3B monthly return'));

  const qrmpScheme = gst.schemes.find((s) => s.key === 'quarterly_qrmp');
  assert.ok(qrmpScheme, 'QRMP quarterly scheme exists');

  const itr = DEFAULT_SERVICE_FILING_SCHEDULES['ITR Filing'];
  assert.ok(itr, 'ITR schedule exists');
  const nonAudit = itr.categories.find((c) => c.key === 'non_audit');
  assert.ok(nonAudit, 'Non-audit category exists');
  assert.ok(nonAudit.rules.includes('Income tax return filing'));
});

test('buildDeadlineDocs calculates statutory due dates and applies custom overrides from filingConfig', () => {
  const owner = new mongoose.Types.ObjectId();
  const clientId = new mongoose.Types.ObjectId();
  const employeeId = new mongoose.Types.ObjectId();
  const engagementId = new mongoose.Types.ObjectId();

  const rule = {
    _id: new mongoose.Types.ObjectId(),
    name: 'GSTR-3B monthly return',
    service: 'GST Return',
    frequency: 'monthly',
    dueDateRule: { basis: 'day_after_period_month', day: 20, monthsAfterPeriod: 1 },
  };

  // Case A: Default statutory day (20th)
  const defaultEngagements = [
    {
      _id: engagementId,
      service: 'GST Return',
      assignedEmployeeId: employeeId,
      filingConfig: {},
    },
  ];

  const docs = buildDeadlineDocs({
    owner,
    client: { _id: clientId, assignedEmployeeId: employeeId },
    engagements: defaultEngagements,
    rule,
    financialYear: '2026-27',
  });

  assert.equal(docs.length, 12, '12 monthly deadlines generated for the year');
  assert.equal(docs[0].assignedTo.toString(), employeeId.toString());
  // April 2026 return is due on May 20, 2026
  const aprilDue = new Date(docs[0].dueAt);
  assert.equal(aprilDue.getUTCDate(), 20, 'Due on 20th of following month');
  assert.equal(aprilDue.getUTCMonth(), 4, 'May (month index 4)');

  // Case B: Freedom to override day anytime (e.g. customized to 15th)
  const customEngagements = [
    {
      _id: engagementId,
      service: 'GST Return',
      assignedEmployeeId: employeeId,
      filingConfig: { gstr3bDay: 15 },
    },
  ];

  const customDocs = buildDeadlineDocs({
    owner,
    client: { _id: clientId, assignedEmployeeId: employeeId },
    engagements: customEngagements,
    rule,
    financialYear: '2026-27',
  });

  assert.equal(customDocs.length, 12);
  const customAprilDue = new Date(customDocs[0].dueAt);
  assert.equal(customAprilDue.getUTCDate(), 15, 'Due on custom overridden 15th day');
});

test('scanAndCreateFilingTasks automatically generates filing task 10 days before due date and sends web notifications to both employee and admin', async () => {
  const owner = new mongoose.Types.ObjectId();
  const clientId = new mongoose.Types.ObjectId();
  const employeeId = new mongoose.Types.ObjectId();
  const deadlineId = new mongoose.Types.ObjectId();

  const now = new Date('2026-05-10T10:00:00Z');
  // Deadline due in 10 days: 2026-05-20
  const dueAt = new Date('2026-05-20T18:30:00Z');

  // Stub CaDeadline.find
  const mockDeadline = {
    _id: deadlineId,
    owner,
    client: {
      _id: clientId,
      name: 'Sharma Traders',
      branchId: null,
      assignedEmployeeId: employeeId,
    },
    ruleName: 'GSTR-3B monthly return',
    service: 'GST Return',
    periodLabel: 'April 2026',
    dueAt,
    status: 'upcoming',
    assignedTo: employeeId,
    engagement: null,
    taskCreated10dAt: null,
    taskId: null,
  };

  const originalDeadlineFind = CaDeadline.find;
  const originalDeadlineUpdateOne = CaDeadline.updateOne;
  const originalTaskFindOne = CaTask.findOne;
  const originalTaskCreate = CaTask.create;
  const originalNotificationCreate = CaNotification.create;
  const originalPreferenceFindOne = CaNotificationPreference.findOne;
  const originalSettingsFindOne = CaSettings.findOne;

  let createdTaskData = null;
  let deadlineUpdatedWith = null;
  const notificationsCreated = [];

  try {
    CaSettings.findOne = () => ({
      select: () => ({
        lean: async () => ({ serviceTypes: [] }),
      }),
    });

    CaNotificationPreference.findOne = () => ({
      select: () => ({
        lean: async () => null,
      }),
    });

    CaDeadline.find = () => ({
      populate: () => ({
        limit: async () => [mockDeadline],
      }),
    });

    CaTask.findOne = () => ({
      select: () => ({
        lean: async () => null, // No existing task
      }),
    });

    CaTask.create = async (payload) => {
      createdTaskData = payload;
      return { _id: new mongoose.Types.ObjectId(), ...payload };
    };

    CaDeadline.updateOne = async (query, update) => {
      deadlineUpdatedWith = { query, update };
      return { modifiedCount: 1 };
    };

    CaNotification.create = async (payload) => {
      notificationsCreated.push(payload);
      return payload;
    };

    const result = await scanAndCreateFilingTasks({
      now,
      daysAhead: 10,
      owner,
      clientId,
    });

    assert.equal(result.dueDeadlines, 1);
    assert.equal(result.tasksCreated, 1);
    assert.ok(createdTaskData, 'Filing task was created');
    assert.equal(createdTaskData.priority, 'high', 'Priority is high');
    assert.equal(createdTaskData.autoGenerated, true, 'Marked as autoGenerated');
    assert.equal(createdTaskData.assignee.toString(), employeeId.toString(), 'Assigned to CA employee');
    assert.equal(createdTaskData.deadline.toString(), deadlineId.toString(), 'Linked to deadline');
    assert.equal(createdTaskData.title, 'File GSTR-3B monthly return for Sharma Traders (April 2026)');
    assert.ok(createdTaskData.checklist.length >= 4, 'Default filing checklist added');

    // Deadline was marked with taskCreated10dAt
    assert.ok(deadlineUpdatedWith, 'Deadline was updated');
    assert.ok(deadlineUpdatedWith.update.$set.taskCreated10dAt, 'taskCreated10dAt set');

    // Web reminders sent to both employee and admin
    assert.equal(notificationsCreated.length, 2, 'Notifications sent to both employee and workspace owner');
    const recipients = notificationsCreated.map((n) => n.recipient.toString());
    assert.ok(recipients.includes(employeeId.toString()), 'Employee notified');
    assert.ok(recipients.includes(owner.toString()), 'Admin/owner notified');
    assert.ok(notificationsCreated[0].message.includes('Filing Alert (Due in 10 days)'));
  } finally {
    CaDeadline.find = originalDeadlineFind;
    CaDeadline.updateOne = originalDeadlineUpdateOne;
    CaTask.findOne = originalTaskFindOne;
    CaTask.create = originalTaskCreate;
    CaNotification.create = originalNotificationCreate;
    CaNotificationPreference.findOne = originalPreferenceFindOne;
    CaSettings.findOne = originalSettingsFindOne;
  }
});

test('scanAndCreateFilingTasks is idempotent and does not create duplicate tasks', async () => {
  const owner = new mongoose.Types.ObjectId();
  const clientId = new mongoose.Types.ObjectId();
  const deadlineId = new mongoose.Types.ObjectId();
  const existingTaskId = new mongoose.Types.ObjectId();

  const originalDeadlineFind = CaDeadline.find;
  const originalDeadlineUpdateOne = CaDeadline.updateOne;
  const originalTaskFindOne = CaTask.findOne;
  const originalTaskCreate = CaTask.create;

  let taskCreateCalled = false;

  try {
    CaDeadline.find = () => ({
      populate: () => ({
        limit: async () => [
          {
            _id: deadlineId,
            owner,
            client: { _id: clientId, name: 'Apex Ltd' },
            dueAt: new Date(Date.now() + 5 * 86_400_000),
            taskCreated10dAt: null,
          },
        ],
      }),
    });

    // Existing task found
    CaTask.findOne = () => ({
      select: () => ({
        lean: async () => ({ _id: existingTaskId }),
      }),
    });

    CaTask.create = async () => {
      taskCreateCalled = true;
    };

    CaDeadline.updateOne = async () => ({ modifiedCount: 1 });

    const result = await scanAndCreateFilingTasks({ now: new Date(), daysAhead: 10 });

    assert.equal(result.tasksCreated, 0, 'No duplicate task created');
    assert.equal(taskCreateCalled, false, 'CaTask.create was not called');
  } finally {
    CaDeadline.find = originalDeadlineFind;
    CaDeadline.updateOne = originalDeadlineUpdateOne;
    CaTask.findOne = originalTaskFindOne;
    CaTask.create = originalTaskCreate;
  }
});
