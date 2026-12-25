// Run only from an operator shell with the intended MongoDB environment.
// Usage: node scripts/super-admin-access.mjs grant person@example.com
//        node scripts/super-admin-access.mjs revoke person@example.com
import 'dotenv/config';
import mongoose from 'mongoose';
import User from '../models/User.js';
import ImpersonationSession from '../models/ImpersonationSession.js';

const [action, email] = process.argv.slice(2);
if (!['grant', 'revoke'].includes(action) || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Usage: node scripts/super-admin-access.mjs grant|revoke person@example.com');
  process.exitCode = 1;
} else if (!process.env.MONGODB_URI) {
  console.error('MONGODB_URI is required');
  process.exitCode = 1;
} else {
  try {
    await mongoose.connect(process.env.MONGODB_URI);
    const user = await User.findOne({ email: email.toLowerCase() }).select('_id email role password workspaceId');
    if (!user) throw new Error('Existing login not found');
    if (user.workspaceId && String(user.workspaceId) !== String(user._id)) throw new Error('Workspace staff cannot be platform super admins');
    if (action === 'grant' && !user.password) throw new Error('Set an account password before granting super admin access');
    if (action === 'revoke' && user.role !== 'super_admin') throw new Error('Account is not a super admin');
    user.role = action === 'grant' ? 'super_admin' : 'user';
    await user.save();
    if (action === 'revoke') await ImpersonationSession.updateMany({ actorId: user._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    console.log(`${action === 'grant' ? 'Granted' : 'Revoked'} super admin access for ${user.email}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
