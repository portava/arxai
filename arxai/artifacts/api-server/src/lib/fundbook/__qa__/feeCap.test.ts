// Fund Book fees never exceed the amount they are charged on, and a NONE
// speed tier is free even when a minimum fee is left on the row.
//
// Before: the seeded EMERGENCY tier (3%, $100 minimum) on a $50 withdrawal
// wrote a $100 fee line and paid out $0; a NONE tier with minFee=5 charged $5.
//
// Run: node --import tsx --test src/lib/fundbook/__qa__/feeCap.test.ts (CI: test:fast-unit)

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeDepositFees, computeSpeedFee, computeWithdrawalFees, type SpeedTierFeeConfig } from "../feeEngine.js";

const tier = (t: Partial<SpeedTierFeeConfig>): SpeedTierFeeConfig => ({
  feeMode: "PERCENTAGE", flatFee: 0, percentageFee: 0, minFee: null, maxFee: null, ...t,
});
const EMERGENCY = tier({ percentageFee: 3, minFee: 100 });
const FULL_EXIT = tier({ feeMode: "BOTH", flatFee: 50, percentageFee: 1 });

test("a NONE tier charges nothing, whatever its minFee", () => {
  assert.equal(computeSpeedFee(tier({ feeMode: "NONE", flatFee: 9, percentageFee: 9, minFee: 5 }), 1000), 0);
});

test("a minimum fee is capped at the gross", () => {
  assert.equal(computeSpeedFee(EMERGENCY, 50), 50, "$100 minimum on $50 charges $50");
  assert.equal(computeSpeedFee(EMERGENCY, 1000), 100, "minimum still applies when it fits");
  assert.equal(computeSpeedFee(EMERGENCY, 10_000), 300, "3% above the minimum");
  assert.equal(computeSpeedFee(FULL_EXIT, 30), 30, "$50 flat on a $30 exit charges $30");
});

test("withdrawal fee lines sum to at most the gross, and to the total", () => {
  const cases = [
    { grossAmount: 50, tier: EMERGENCY, liquidityFeePct: 2, performanceFeePct: 20, performanceGainAboveHighWater: 40 },
    { grossAmount: 30, tier: FULL_EXIT, liquidityFeePct: 1 },
    { grossAmount: 120, tier: EMERGENCY, liquidityFeePct: 5, performanceFeePct: 50, performanceGainAboveHighWater: 100 },
    { grossAmount: 1000, tier: tier({ percentageFee: 1 }), liquidityFeePct: 1, performanceFeePct: 20, performanceGainAboveHighWater: 100 },
  ];
  for (const c of cases) {
    const f = computeWithdrawalFees(c);
    const lines = f.components.reduce((s, x) => s + x.amount, 0);
    assert.ok(f.totalFee <= c.grossAmount + 1e-9, `total ${f.totalFee} <= gross ${c.grossAmount}`);
    assert.equal(Math.round(lines * 100), Math.round(f.totalFee * 100), "ledger lines = total fee");
    assert.equal(Math.round((f.netAmount + f.totalFee) * 100), Math.round(c.grossAmount * 100), "net + fees = gross");
  }
  const small = computeWithdrawalFees(cases[0]!);
  assert.deepEqual([small.speedFee, small.liquidityFee, small.performanceFee, small.netAmount], [50, 0, 0, 0]);
  const normal = computeWithdrawalFees(cases[3]!);
  assert.deepEqual([normal.speedFee, normal.liquidityFee, normal.performanceFee, normal.netAmount], [10, 10, 20, 960],
    "normal-size withdrawals are unchanged");
});

test("deposit fee never exceeds the deposit", () => {
  const d = computeDepositFees({ grossAmount: 20, tier: tier({ feeMode: "FLAT", flatFee: 25 }) });
  assert.deepEqual([d.speedFee, d.totalFee, d.netAmount], [20, 20, 0]);
  assert.equal(d.components[0]!.amount, 20);
});
