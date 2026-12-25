// Billing API contract tests. No framework: `node --test scripts/billing-contract.test.mjs`
// Needs the dev stack up (agent-node :5000 + Mongo + Redis).
// Env: BILLING_TEST_USER_ID=<real user _id>  (minted JWT via ACCESS_TOKEN_KEY in .env)
//   BASE_URL default http://localhost:5000/api
//   --live  also creates ONE real Razorpay test order (no charge) + bad-signature verify.
// Safe by default: no orders created, no wallet writes.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";

process.loadEnvFile(new URL("../.env", import.meta.url));

const BASE = process.env.BASE_URL || "http://localhost:5000/api";
const LIVE = process.argv.includes("--live") || process.env.BILLING_LIVE === "1";
const userId = process.env.BILLING_TEST_USER_ID;

let auth = "";
const req = (path, opts = {}) =>
  fetch(`${BASE}${path}`, {
    ...opts,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth}`, ...(opts.headers || {}) },
  });
const ordersCol = () => mongoose.connection.db.collection("billingpaymentorders");
const orderByProvider = (providerOrderId) => ordersCol().findOne({ providerOrderId });
const signedWebhook = (payload) => {
  const raw = JSON.stringify(payload);
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET || "").update(raw).digest("hex");
  return fetch(`${BASE}/billing/webhooks/razorpay`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-razorpay-signature": sig },
    body: raw,
  });
};

describe("billing contracts", () => {
  before(async () => {
    assert.ok(userId, "Set BILLING_TEST_USER_ID to a real user _id");
    assert.ok(process.env.ACCESS_TOKEN_KEY, "ACCESS_TOKEN_KEY missing in .env");
    auth = jwt.sign({ userId }, process.env.ACCESS_TOKEN_KEY, { expiresIn: "5m" });
    await mongoose.connect(process.env.MONGODB_URI);
  });
  after(() => mongoose.disconnect());

  it("auth works (GET /billing/summary 200)", async () => {
    const r = await req("/billing/summary");
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.data.balance, "summary has balance");
  });

  it("no token -> 403", async () => {
    const r = await fetch(`${BASE}/billing/summary`);
    assert.equal(r.status, 403);
  });

  it("packages served from DB", async () => {
    const r = await req("/billing/packages");
    assert.equal(r.status, 200);
    const pkg = (await r.json()).data;
    assert.ok(Array.isArray(pkg.tiers) && pkg.tiers.length === 3, "3 tiers");
    assert.equal(pkg.gstRateBps, 1800);
    // Everything the client renders comes from this doc: no hardcoded mirrors.
    assert.deepEqual(Object.keys(pkg.providerTiers || {}).sort(), ["premium", "standard", "value"]);
    assert.ok(pkg.providerTiers.premium.includes("cartesia"), "premium map has cartesia");
    assert.ok(Number.isSafeInteger(pkg.lowBalanceThresholdPaise) && pkg.lowBalanceThresholdPaise >= 0, "alert threshold present");
    // Bounds are env-driven (single source of truth for the client).
    const minEnv = Number(process.env.MIN_TOPUP_AMOUNT);
    const maxEnv = Number(process.env.MAX_TOPUP_AMOUNT);
    assert.equal(pkg.minPaise, Number.isFinite(minEnv) && minEnv > 0 ? Math.round(minEnv * 100) : 100);
    assert.equal(pkg.maxPaise, Number.isFinite(maxEnv) && maxEnv > 0 ? Math.round(maxEnv * 100) : null);
  });

  it("quote splits GST server-side", async () => {
    const r = await req("/billing/quote", { method: "POST", body: JSON.stringify({ subtotalPaise: 149900 }) });
    assert.equal(r.status, 200);
    const q = (await r.json()).data;
    assert.equal(q.subtotal.paise, 149900);
    assert.equal(q.gst.paise, 26982);
    assert.equal(q.total.paise, 176882);
    assert.equal(q.credits.paise, 149900);
    const bad = await req("/billing/quote", { method: "POST", body: JSON.stringify({ subtotalPaise: 50 }) });
    assert.equal(bad.status, 400);
    // Env bounds: MIN_TOPUP_AMOUNT=10 (₹10) floor, MAX empty = no ceiling.
    const belowMin = await req("/billing/quote", { method: "POST", body: JSON.stringify({ subtotalPaise: 999 }) });
    assert.equal(belowMin.status, 400);
    const atMin = await req("/billing/quote", { method: "POST", body: JSON.stringify({ subtotalPaise: 1000 }) });
    assert.equal(atMin.status, 200);
    const big = await req("/billing/quote", { method: "POST", body: JSON.stringify({ subtotalPaise: 5000001 }) });
    assert.equal(big.status, 200);
  });

  it("usage by-agent rolls up per agent", async () => {
    const r = await req("/billing/usage/by-agent");
    assert.equal(r.status, 200);
    const body = (await r.json()).data;
    assert.ok(Array.isArray(body.byAgent), "byAgent array");
    for (const row of body.byAgent) {
      assert.equal(typeof row.agent, "string");
      assert.ok(Number.isSafeInteger(row.calls) && row.calls > 0, "calls positive int");
      assert.ok(typeof row.minutes === "number" && row.minutes > 0, "minutes positive");
      assert.ok(typeof row.costInr === "number" && row.costInr > 0, "cost positive");
    }
    // Sorted by spend descending.
    const costs = body.byAgent.map((row) => row.costInr);
    assert.deepEqual(costs, [...costs].sort((a, b) => b - a));
    const bad = await req("/billing/usage/by-agent?startDate=not-a-date");
    assert.equal(bad.status, 400);
  });

  it("analytics overview has burn, runway, series, top-ups", async () => {
    const r = await req("/billing/analytics/overview");
    assert.equal(r.status, 200);
    const a = (await r.json()).data;
    assert.ok(a.balance && Number.isSafeInteger(a.balance.paise), "balance");
    assert.ok(a.avgDailyBurn && Number.isSafeInteger(a.avgDailyBurn.paise), "burn");
    assert.ok(a.runwayDays === null || (Number.isInteger(a.runwayDays) && a.runwayDays >= 0), "runway null or int");
    assert.ok(Array.isArray(a.dailySpend), "daily series");
    for (const d of a.dailySpend) {
      assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/, "day bucket");
      assert.ok(Number.isSafeInteger(d.paise), "day paise");
    }
    assert.ok(Array.isArray(a.topAgents) && a.topAgents.length <= 3, "top 3 agents");
    assert.ok(Array.isArray(a.recentTopups) && a.recentTopups.length <= 5, "recent top-ups");
  });

  it("order amount matrix", async () => {
    const cases = [
      [{}, 400],
      [{ subtotalPaise: "abc" }, 400],
      [{ subtotalPaise: 50 }, 400],
      [{ subtotalPaise: 999 }, 400],
      [{ subtotalPaise: 149950.5 }, 400],
    ];
    for (const [body, want] of cases) {
      const r = await req("/billing/orders", { method: "POST", body: JSON.stringify(body) });
      assert.equal(r.status, want, `POST /orders ${JSON.stringify(body)}`);
    }
  });

  it("verify unknown order -> 404", async () => {
    const r = await req("/billing/orders/order_fake123/verify", {
      method: "POST",
      body: JSON.stringify({ paymentId: "pay_x", signature: "00".repeat(32) }),
    });
    assert.equal(r.status, 404);
  });

  it("webhook without signature -> 401", async () => {
    const r = await fetch(`${BASE}/billing/webhooks/razorpay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "payment.captured" }),
    });
    assert.equal(r.status, 401);
  });

  // Full failed-payment lifecycle on ONE test order (test keys, no charge):
  // bad verify -> failureReason stamped, still created -> payment.failed
  // webhook -> failed -> late captured -> 409, no credit.
  let doomed = "";
  it("bad verify stamps failureReason, order stays created", async () => {
    const created = await req("/billing/orders", { method: "POST", body: JSON.stringify({ subtotalPaise: 149900 }) });
    assert.equal(created.status, 201);
    doomed = (await created.json()).data.orderId;
    assert.ok(doomed && !doomed.startsWith("local_"), "real provider order id");
    const bad = await req(`/billing/orders/${doomed}/verify`, {
      method: "POST",
      body: JSON.stringify({ paymentId: "pay_testbad1", signature: "0".repeat(64) }),
    });
    assert.equal(bad.status, 400);
    const row = await orderByProvider(doomed);
    assert.equal(row.status, "created");
    assert.match(row.failureReason, /signature/i);
  });

  it("payment.failed webhook marks order failed", async () => {
    const r = await signedWebhook({ event: "payment.failed", payload: { payment: { entity: { order_id: doomed, id: "pay_testfail1", error_code: "BAD_REQUEST_ERROR", error_description: "Payment failed: card declined." } } } });
    assert.equal(r.status, 200);
    const row = await orderByProvider(doomed);
    assert.equal(row.status, "failed");
    assert.match(row.failureReason, /declined/);
  });

  it("captured-after-failed does not credit (409)", async () => {
    const r = await signedWebhook({ event: "payment.captured", payload: { payment: { entity: { order_id: doomed, id: "pay_testcap1" } } } });
    assert.equal(r.status, 409);
    const n = await mongoose.connection.db.collection("billingledgerentries").countDocuments({ sourceId: "pay_testcap1" });
    assert.equal(n, 0, "no credit written");
  });

  it("admin tiers PATCH validates + applies, non-admin 403", async () => {
    const denied = await req("/billing/packages", { method: "PATCH", body: JSON.stringify({ label: "nope" }) });
    assert.equal(denied.status, 403);
    const vid = new mongoose.Types.ObjectId("67f8ea6ed1df763c61a467d6");
    await mongoose.connection.db.collection("users").updateOne({ _id: vid }, { $set: { role: "admin" } });
    const adminAuth = jwt.sign({ userId: "67f8ea6ed1df763c61a467d6" }, process.env.ACCESS_TOKEN_KEY, { expiresIn: "5m" });
    const adminPatch = (body) => fetch(`${BASE}/billing/packages`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminAuth}` }, body: JSON.stringify(body) });
    try {
      for (const bad of [[], [{ tier: "value", label: "", ratePaisePerMin: 350 }], [{ tier: "value", label: "Value", ratePaisePerMin: -5 }], [{ tier: "ultra", label: "Ultra", ratePaisePerMin: 999 }], [{ tier: "value", label: "A", ratePaisePerMin: 350 }, { tier: "value", label: "B", ratePaisePerMin: 360 }]]) {
        const r = await adminPatch({ tiers: bad });
        assert.equal(r.status, 400, `bad tiers ${JSON.stringify(bad)}`);
      }
      const before = (await (await req("/billing/packages")).json()).data.tiers;
      const renamed = before.map((t) => (t.tier === "value" ? { ...t, label: "Value Saver" } : t));
      const ok = await adminPatch({ tiers: renamed });
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).data.tiers.find((t) => t.tier === "value").label, "Value Saver");
      const back = await adminPatch({ tiers: before.map(({ tier, label, ratePaisePerMin }) => ({ tier, label, ratePaisePerMin })) });
      assert.equal(back.status, 200);
      assert.equal((await back.json()).data.tiers.find((t) => t.tier === "value").label, "Value");
    } finally {
      await mongoose.connection.db.collection("users").updateOne({ _id: vid }, { $set: { role: "user" } });
      const { deleteCached } = await import("../config/cached.js");
      await deleteCached("user:67f8ea6ed1df763c61a467d6");
    }
  });

  it("markOrderFailed only moves created orders", async () => {
    const { markOrderFailed } = await import("../controllers/billingController.js");
    const mk = (suffix, status) => ordersCol().insertOne({ owner: new mongoose.Types.ObjectId(userId), provider: "razorpay", providerOrderId: `local_unit_test_${suffix}`, amountPaise: 100, status, failureReason: "" }).then((r) => r.insertedId);
    const id1 = await mk("move1", "created");
    await markOrderFailed({ _id: id1 }, "unit boom");
    assert.equal((await ordersCol().findOne({ _id: id1 })).status, "failed");
    await markOrderFailed({ _id: id1 }, "second");
    assert.equal((await ordersCol().findOne({ _id: id1 })).failureReason, "unit boom");
    const id2 = await mk("move2", "paid");
    await markOrderFailed({ _id: id2 }, "unit boom");
    const paid = await ordersCol().findOne({ _id: id2 });
    assert.equal(paid.status, "paid");
    assert.equal(paid.failureReason, "");
    await ordersCol().deleteMany({ providerOrderId: /^local_unit_test_/ });
  });

  it("rate limit (55x POST /orders -> at least one 429)", async () => {
    // Only order/verify routes carry protectedRouteLimiter; 400s still count.
    const statuses = [];
    for (let i = 0; i < 55; i++) {
      statuses.push((await req("/billing/orders", { method: "POST", body: "{}" })).status);
    }
    assert.ok(statuses.includes(429), `expected a 429, got: ${[...new Set(statuses)]}`);
  });

  it("live: GST-correct order + bad signature verify (opt-in --live)", async (t) => {
    if (!LIVE) return t.skip("pass --live to hit Razorpay test API");
    const created = await req("/billing/orders", { method: "POST", body: JSON.stringify({ subtotalPaise: 149900 }) });
    assert.equal(created.status, 201);
    const order = (await created.json()).data;
    assert.ok(order.orderId && order.keyId, "order has id + key");
    assert.equal(order.amount.paise, 176882, "Razorpay charges subtotal+GST");
    assert.equal(order.subtotal.paise, 149900, "credits equal subtotal");
    const bad = await req(`/billing/orders/${order.orderId}/verify`, {
      method: "POST",
      body: JSON.stringify({ paymentId: "pay_test", signature: "0".repeat(64) }),
    });
    assert.equal(bad.status, 400); // no credit written
  });
});
