/* eslint-disable no-console */
// One-off decouple sweep: soft-deactivate every non-staff login (clients +
// their team sub-accounts) so ai-agent goes admins-only. Data rows are
// untouched; restore per-account from the Clients page Deleted view.
//
//   BACK UP FIRST: mongodump --uri="$MONGODB_URI" --out=/tmp/ai-agent-backup
//   Dry run (default):  node scripts/deactivate-clients-sweep.js
//   Execute:            node scripts/deactivate-clients-sweep.js --execute

import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();

const execute = process.argv.includes('--execute');

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent');
  const Users = mongoose.connection.collection('users');

  const staff = await Users.countDocuments({ role: { $in: ['admin', 'super_admin'] }, deletedAt: null });
  const activeClients = await Users.find({ role: 'user', deletedAt: null })
    .project({ _id: 1, email: 1, workspaceId: 1 })
    .toArray();
  const alreadyGone = await Users.countDocuments({ role: 'user', deletedAt: { $ne: null } });

  console.log(`staff kept (admin/super_admin): ${staff}`);
  console.log(`active client/team logins:       ${activeClients.length}`);
  console.log(`already deactivated:              ${alreadyGone}`);

  if (!execute) {
    console.log('\nDRY RUN — nothing changed. Re-run with --execute (after a mongodump).');
    const sample = activeClients.slice(0, 10).map((u) => u.email);
    if (sample.length) console.log('sample:', sample.join(', '));
    return;
  }

  const now = new Date();
  const ids = activeClients.map((u) => u._id);
  if (!ids.length) {
    console.log('Nothing to deactivate.');
    return;
  }
  const res = await Users.updateMany(
    { _id: { $in: ids } },
    { $set: { deletedAt: now, deletedBy: null }, $unset: { refreshToken: 1 } },
  );
  console.log(`\nDEACTIVATED ${res.modifiedCount} logins. Restart agent-node so caches drop (or wait ~10 min TTL).`);
};

run()
  .catch((e) => { console.error('sweep failed:', e.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
