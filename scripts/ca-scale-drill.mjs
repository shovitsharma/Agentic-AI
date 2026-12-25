import mongoose from 'mongoose';
import Queue from 'bull';
import CaClient from '../models/CaClient.js';
import CaTask from '../models/CaTask.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/ca_platform_scale_drill';
const parsed = new URL(uri);
if (!['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname)) throw new Error('This drill only runs against a local MongoDB database');
const dbName = parsed.pathname.slice(1) || 'ca_platform_scale_drill';
if (!dbName.startsWith('ca_platform_scale_drill')) throw new Error('Use a ca_platform_scale_drill* scratch database');
const keep = process.argv.includes('--keep');
const owner = new mongoose.Types.ObjectId();
const branch = new mongoose.Types.ObjectId();
const clientsCount = 5000;
const tasksCount = 10000;
const percentile = (values, p) => values.slice().sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
const timeMs = (start) => Number(process.hrtime.bigint() - start) / 1e6;

let queue;
try {
  await mongoose.connect(uri);
  await Promise.all([CaClient.createIndexes(), CaTask.createIndexes()]);
  const now = Date.now();
  const clients = Array.from({ length: clientsCount }, (_, i) => ({
    owner, branchId: i % 2 ? branch : null, name: `Scale Drill Client ${i}`, phone: String(7000000000 + i),
    email: `scale-${i}@example.invalid`, stage: i % 3 ? 'active' : 'enquiry', serviceType: 'ITR Filing', archivedAt: null,
    createdAt: new Date(now - i * 1000), updatedAt: new Date(now - i * 1000),
  }));
  await CaClient.insertMany(clients, { ordered: false });
  const clientIds = await CaClient.find({ owner, branchId: branch }).select('_id').lean();
  const tasks = Array.from({ length: tasksCount }, (_, i) => ({
    owner, branchId: i % 2 ? branch : null, client: clientIds[i % clientIds.length]._id,
    title: `Scale Drill Task ${i}`, status: i % 4 ? 'open' : 'done', priority: i % 3 ? 'medium' : 'high',
    dueAt: new Date(now + (i % 90) * 60_000), archivedAt: null,
    createdAt: new Date(now - i * 500), updatedAt: new Date(now - i * 500),
  }));
  await CaTask.insertMany(tasks, { ordered: false });

  const clientQuery = { owner, branchId: branch, archivedAt: null };
  const taskQuery = { owner, branchId: branch, archivedAt: null, status: 'open' };
  const clientPlan = await CaClient.find(clientQuery).sort({ updatedAt: -1 }).limit(100).explain('executionStats');
  const taskPlan = await CaTask.find(taskQuery).sort({ dueAt: 1 }).limit(100).explain('executionStats');
  const clientTimes = []; const taskTimes = [];
  await Promise.all(Array.from({ length: 20 }, async () => {
    for (let i = 0; i < 5; i += 1) {
      let started = process.hrtime.bigint();
      await CaClient.find(clientQuery).sort({ updatedAt: -1 }).limit(100).lean();
      clientTimes.push(timeMs(started));
      started = process.hrtime.bigint();
      await CaTask.find(taskQuery).sort({ dueAt: 1 }).limit(100).lean();
      taskTimes.push(timeMs(started));
    }
  }));

  queue = new Queue('caScaleDrill', { redis: { host: '127.0.0.1', port: 6379 }, defaultJobOptions: { removeOnComplete: true } });
  queue.process('noop', 10, async (job) => ({ item: job.data.item }));
  await queue.isReady();
  const queueStart = process.hrtime.bigint();
  let completed = 0;
  let resolveAllJobs;
  const allJobsFinished = new Promise((resolve) => { resolveAllJobs = resolve; });
  queue.on('global:completed', () => { completed += 1; if (completed === 100) resolveAllJobs(); });
  const jobs = await Promise.all(Array.from({ length: 100 }, (_, item) => queue.add('noop', { item })));
  await allJobsFinished;
  const queueMs = timeMs(queueStart);
  console.log(JSON.stringify({
    database: dbName, synthetic: { clients: clientsCount, tasks: tasksCount },
    listReadLoad: { concurrentReaders: 20, readsPerList: 5, clientsP50Ms: +percentile(clientTimes, 0.5).toFixed(2), clientsP95Ms: +percentile(clientTimes, 0.95).toFixed(2), tasksP50Ms: +percentile(taskTimes, 0.5).toFixed(2), tasksP95Ms: +percentile(taskTimes, 0.95).toFixed(2) },
    executionStats: { clients: { docsExamined: clientPlan.executionStats.totalDocsExamined, returned: clientPlan.executionStats.nReturned, stage: clientPlan.queryPlanner.winningPlan.stage }, tasks: { docsExamined: taskPlan.executionStats.totalDocsExamined, returned: taskPlan.executionStats.nReturned, stage: taskPlan.queryPlanner.winningPlan.stage } },
    localQueue: { jobsCompleted: jobs.length, elapsedMs: +queueMs.toFixed(2), jobsPerSecond: +(jobs.length * 1000 / queueMs).toFixed(1) },
    keptForBackupRestore: keep,
  }, null, 2));
} finally {
  if (queue) { await queue.empty().catch(() => {}); await queue.obliterate({ force: true }).catch(() => {}); await queue.close(); }
  if (!keep && mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
}
