// Pure budget-math tests. Run: node --test scripts/billing-budget.test.mjs
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BLOCK_MINUTES, blockPaise, blocksForMinutes, estimatePaise, affordableMinutes, capMinutes, staticCallBudget } from "../utils/billing.js";

describe("billing budget math", () => {
  it("30s blocks cost half a minute rounded", () => {
    assert.equal(BLOCK_MINUTES, 0.5);
    assert.equal(blockPaise(350), 175);
    assert.equal(blockPaise(500), 250);
    assert.equal(blockPaise(680), 340);
  });

  it("estimate covers a 2-min flow max at premium", () => {
    assert.equal(blocksForMinutes(2), 4);
    assert.equal(estimatePaise(680, 2), 1360); // ₹13.60
  });

  it("₹1 cannot afford premium; dust balance caps to 0 (rejected downstream)", () => {
    assert.equal(capMinutes(100, 680, 2), null);
    assert.equal(capMinutes(200, 350, 2), 0);
  });

  it("cap is min(flow max, affordable)", () => {
    assert.equal(affordableMinutes(149900, 680), 220);
    assert.equal(capMinutes(149900, 680, 2), 2);
    assert.equal(capMinutes(680, 680, 10), 1);
  });

  it("allows a funded static recording shorter than one 30s billing block", () => {
    const budget = staticCallBudget(226261, 200, 8.8 / 60);
    assert.deepEqual(budget, { requiredPaise: 100, cappedMinutes: 8.8 / 60 });
    assert.equal(staticCallBudget(99, 200, 8.8 / 60), null);
  });
});
