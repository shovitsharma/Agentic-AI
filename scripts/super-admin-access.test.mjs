import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import axios from 'axios';
import '../config/agentService.js';
import authRoutes from '../routes/auth.js';
import billingRoutes from '../routes/billing.js';
import passwordRoutes from '../routes/password.js';
import verifyJWT from '../middleware/verifyJWT.js';
import User from '../models/User.js';
import BillingWallet from '../models/BillingWallet.js';
import ImpersonationAudit from '../models/ImpersonationAudit.js';
import ImpersonationSession from '../models/ImpersonationSession.js';
import { hashToken } from '../services/impersonation.js';
import { setCached } from '../config/cached.js';

test('Node sends its service token only to the Python service', async () => {
  const previousUrl = process.env.AGENT_SERVICE_URL;
  process.env.AGENT_SERVICE_URL = 'http://127.0.0.1:8000';
  try {
    const adapter = async (config) => ({ data: config.headers.get('x-service-token') || null, status: 200, statusText: 'OK', headers: {}, config });
    const internal = await axios.get('http://127.0.0.1:8000/telephony/test', { adapter });
    const external = await axios.get('https://example.com/telephony/test', { adapter });
    assert.equal(internal.data, process.env.SERVICE_TOKEN);
    assert.equal(external.data, null);
  } finally {
    if (previousUrl === undefined) delete process.env.AGENT_SERVICE_URL;
    else process.env.AGENT_SERVICE_URL = previousUrl;
  }
});

test('super admin can switch between full tenant contexts without crossing accounts', async () => {
  const uri = process.env.IMPERSONATION_TEST_MONGO_URI;
  assert.match(uri || '', /^mongodb:\/\/127\.0\.0\.1:27029\/impersonation_test_/);
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/auth', authRoutes);
  app.use('/api/billing', billingRoutes);
  app.use('/api/password', passwordRoutes);
  app.get('/api/test/identity', verifyJWT, (req, res) => res.json({ actor: String(req.actor._id), owner: String(req.user._id) }));
  app.use((error, _req, res, _next) => res.status(error.statusCode || 500).json({ message: error.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const origin = process.env.FRONTEND_URL;

  try {
    const actor = await User.create({ email: 'operator@test.example', name: 'Operator', password: 'SafePassword123', role: 'super_admin' });
    const ownerA = await User.create({ email: 'a@test.example', name: 'Tenant A', password: 'SafePassword123' });
    const ownerB = await User.create({ email: 'b@test.example', name: 'Tenant B', password: 'SafePassword123' });
    const normal = await User.create({ email: 'normal@test.example', name: 'Normal', password: 'SafePassword123' });
    const platformAdmin = await User.create({ email: 'platform@test.example', name: 'Platform Admin', password: 'SafePassword123', role: 'admin' });
    actor.refreshToken = actor.generateRefreshToken();
    normal.refreshToken = normal.generateRefreshToken();
    await actor.save(); await normal.save();
    await BillingWallet.create([{ owner: ownerA._id, balancePaise: 1200 }, { owner: ownerB._id, balancePaise: 3400 }]);
    const actorCookies = `AccessToken=${actor.generateAccessToken()}; RefreshToken=${actor.refreshToken}`;
    const normalCookies = `AccessToken=${normal.generateAccessToken()}; RefreshToken=${normal.refreshToken}`;
    const request = (path, { method = 'GET', cookie = actorCookies, body, withOrigin = true } = {}) => fetch(`${base}${path}`, {
      method,
      headers: { Cookie: cookie, ...(withOrigin ? { Origin: origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const start = (tenantId, cookie = actorCookies, withOrigin = true, password = 'SafePassword123') => request('/auth/impersonation', {
      method: 'POST', cookie, withOrigin,
      body: { tenantId: String(tenantId), reason: 'Investigating customer issue', password },
    });

    assert.equal((await start(ownerA._id, normalCookies)).status, 403);
    assert.equal((await start(ownerA._id, actorCookies, false)).status, 403);
    assert.equal((await start(ownerA._id, actorCookies, true, 'wrong')).status, 403);
    assert.equal((await start(platformAdmin._id)).status, 404);
    const directory = await (await request('/auth/tenants?search=Tenant')).json();
    assert.deepEqual(directory.data.map((row) => row.email).sort(), ['a@test.example', 'b@test.example']);

    const startedA = await start(ownerA._id);
    assert.equal(startedA.status, 200, await startedA.text());
    const tokenA = startedA.headers.get('set-cookie')?.match(/ImpersonationSession=([^;]+)/)?.[1];
    assert.ok(tokenA);
    const cookieA = `${actorCookies}; ImpersonationSession=${tokenA}`;
    await setCached(`user:${actor._id}`, { ...actor.toObject(), role: 'user' }, 600);
    const meA = await (await request('/auth/me', { cookie: cookieA })).json();
    assert.equal(String(meA.data._id), String(ownerA._id));
    assert.equal(String(meA.context.actor._id), String(actor._id));
    assert.equal(meA.context.actor.role, 'super_admin');
    assert.equal(String(meA.context.tenant._id), String(ownerA._id));
    const billA = await (await request('/billing/summary', { cookie: cookieA })).json();
    assert.equal(billA.data.balance.paise, 1200);
    const profile = await request('/auth/me/profile', { method: 'PATCH', cookie: cookieA, body: { businessName: 'Tenant A Updated' } });
    assert.equal(profile.status, 200);
    assert.equal((await User.findById(ownerA._id)).businessName, 'Tenant A Updated');
    assert.equal((await User.findById(ownerB._id)).businessName, '');
    const passwordChange = await request('/password/update-password', { method: 'POST', cookie: cookieA, body: { currentPassword: 'SafePassword123', newPassword: 'TenantANewPassword123' } });
    assert.equal(passwordChange.status, 200);
    assert.equal(await (await User.findById(ownerA._id)).isPasswordCorrect('TenantANewPassword123'), true);

    const startedB = await start(ownerB._id, cookieA, true, '');
    assert.equal(startedB.status, 200, await startedB.text());
    const tokenB = startedB.headers.get('set-cookie')?.match(/ImpersonationSession=([^;]+)/)?.[1];
    const sessionA = await ImpersonationSession.findOne({ tokenHash: hashToken(tokenA) });
    const sessionB = await ImpersonationSession.findOne({ tokenHash: hashToken(tokenB) });
    assert.equal(sessionB.expiresAt.getTime(), sessionA.expiresAt.getTime());
    const cookieB = `${actorCookies}; ImpersonationSession=${tokenB}`;
    assert.equal((await request('/test/identity', { cookie: cookieA })).status, 401);
    const identityB = await (await request('/test/identity', { cookie: cookieB })).json();
    assert.equal(identityB.owner, String(ownerB._id));
    assert.equal(identityB.actor, String(actor._id));
    const billB = await (await request('/billing/summary', { cookie: cookieB })).json();
    assert.equal(billB.data.balance.paise, 3400);

    const stopped = await request('/auth/impersonation', { method: 'DELETE', cookie: cookieB });
    assert.equal(stopped.status, 200);
    assert.equal((await request('/test/identity', { cookie: cookieB })).status, 401);
    const own = await (await request('/auth/me')).json();
    assert.equal(String(own.data._id), String(actor._id));
    assert.equal(own.context.tenant, null);
    assert.ok(await ImpersonationAudit.countDocuments({ actorId: actor._id, action: 'start' }) >= 2);
    assert.equal(await ImpersonationAudit.countDocuments({ actorId: actor._id, action: 'stop', statusCode: 200 }), 1);
    const startedAgain = await start(ownerA._id);
    assert.equal(startedAgain.status, 200);
    const tokenAgain = startedAgain.headers.get('set-cookie')?.match(/ImpersonationSession=([^;]+)/)?.[1];
    await User.updateOne({ _id: actor._id }, { $set: { role: 'user' } });
    assert.equal((await request('/test/identity', { cookie: `${actorCookies}; ImpersonationSession=${tokenAgain}` })).status, 401);
    await User.updateOne({ _id: actor._id }, { $set: { role: 'super_admin' } });
    process.env.SUPER_ADMIN_ACCESS_ENABLED = 'false';
    assert.equal((await start(ownerA._id)).status, 503);
    delete process.env.SUPER_ADMIN_ACCESS_ENABLED;
  } finally {
    delete process.env.SUPER_ADMIN_ACCESS_ENABLED;
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
  }
});
