// Protective auto-close decision table: every eligibility gate, in order.
// Pure; no database, no broker.
//
// Before: a DELAYED exit plan (older than five minutes) or BRIDGE_DISCONNECTED
// data could reach AUTO_CLOSE_ELIGIBLE although stale data must mean alert
// only, and close type TIGHTEN produced a 0% "partial close" recommendation
// or auto-close draft instead of a tighten-stop alert.
//
// Run: node --import tsx --test src/lib/protectiveClose/__qa__/decide.test.ts (CI: test:fast-unit)

import { test } from "node:test";
import assert from "node:assert/strict";
import { decideProtectiveAction, type DecisionInput } from "../decide.js";
import type { EffectiveSettings } from "../settings.js";
import type { ReversalAnalysis } from "../reversalSignals.js";

const settings: EffectiveSettings = {
  enabled: true, inactivityThresholdMin: 15, mode: "AUTO_IF_INACTIVE", closeType: "FULL", partialClosePercent: 50,
  maxAutoClosesPerTrade: 1, cooldownMin: 30, minConfidence: "HIGH", requireMultiSignal: true,
  protectProfitEnabled: false, protectProfitGivebackPct: 50, maxLossProtectionEnabled: false, maxLossProtectionPct: 70,
  killSwitchEngaged: false, optInAt: null, optOutAt: null, source: "row",
};
const reversal: ReversalAnalysis = {
  signals: [
    { signal: "exit_plan_close_now", strength: "strong", evidence: "e" },
    { signal: "near_invalidation", strength: "strong", evidence: "e" },
  ],
  strongCount: 2, moderateCount: 0, confidence: "HIGH", dataStatus: "LIVE",
  currentPnl: -12, peakPnl: null, givebackPercent: null, invalidationLevel: 1.09, reasonSummary: "r",
};
const input = (over: Partial<DecisionInput> = {}, s: Partial<EffectiveSettings> = {}, r: Partial<ReversalAnalysis> = {}): DecisionInput => ({
  userId: 1, tradeKey: "lp_1", symbol: "EURUSD",
  settings: { ...settings, ...s },
  activity: { status: "INACTIVE", lastActiveAt: null, lastTradeInteractionAt: null, lastAiInteractionAt: null, inactiveDurationMs: 3_600_000, reason: "" },
  reversal: { ...reversal, ...r },
  attributionClear: true, paperOnlyLock: false, liveLocked: false, bridgeConnected: true,
  recentDuplicateClose: false, tradeIsOpen: true,
  ...over,
});
const d = (...a: Parameters<typeof input>) => decideProtectiveAction(input(...a));
const active = { status: "ACTIVE" as const, lastActiveAt: null, lastTradeInteractionAt: null, lastAiInteractionAt: null, inactiveDurationMs: 1000, reason: "" };
const unknown = { ...active, status: "UNKNOWN" as const, inactiveDurationMs: null };

test("all gates confirmed → AUTO_CLOSE_ELIGIBLE, full close", () => {
  const out = d();
  assert.deepEqual([out.decision, out.suggestedClosePercent, out.suggestedAction, out.guardsPassed], ["AUTO_CLOSE_ELIGIBLE", 100, "CLOSE_FULL", true]);
  const partial = d({}, { closeType: "PARTIAL", partialClosePercent: 30 });
  assert.deepEqual([partial.decision, partial.suggestedClosePercent, partial.suggestedAction], ["AUTO_CLOSE_ELIGIBLE", 30, "CLOSE_PARTIAL"]);
});

test("hard blocks", () => {
  assert.equal(d({ tradeIsOpen: false }).blockedReason, "TRADE_NOT_OPEN");
  assert.equal(d({ attributionClear: false }).blockedReason, "SHARED_MASTER_ATTRIBUTION_UNCLEAR");
  assert.equal(d({ recentDuplicateClose: true }).blockedReason, "DUPLICATE_WITHIN_COOLDOWN");
  const unk = d({ activity: unknown, recentDuplicateClose: true });
  assert.equal(unk.decision, "ALERT_ONLY", "UNKNOWN activity alerts before any cooldown block");
});

test("every soft gate downgrades to ALERT_ONLY", () => {
  const cases: Array<[string, ReturnType<typeof d>]> = [
    ["kill switch", d({}, { killSwitchEngaged: true })],
    ["not opted in, with signals", d({}, { enabled: false })],
    ["bridge disconnected", d({ bridgeConnected: false })],
    ["INSUFFICIENT data", d({}, {}, { dataStatus: "INSUFFICIENT" })],
    ["INCOMPLETE data", d({}, {}, { dataStatus: "INCOMPLETE" })],
    ["DELAYED data (before: AUTO_CLOSE_ELIGIBLE)", d({}, {}, { dataStatus: "DELAYED" })],
    ["BRIDGE_DISCONNECTED data (before: AUTO_CLOSE_ELIGIBLE)", d({}, {}, { dataStatus: "BRIDGE_DISCONNECTED" })],
    ["mode ALERT_ONLY", d({}, { mode: "ALERT_ONLY" })],
    ["LOW confidence", d({}, {}, { confidence: "LOW" })],
    ["MEDIUM below required HIGH", d({}, {}, { confidence: "MEDIUM" })],
    ["one signal with multi-signal required", d({}, { minConfidence: "MEDIUM" }, { confidence: "MEDIUM", strongCount: 1 })],
    ["auto-if-inactive but active", d({ activity: active })],
  ];
  for (const [name, out] of cases) {
    assert.equal(out.decision, "ALERT_ONLY", name);
    assert.equal(out.suggestedClosePercent, null, name);
  }
  assert.equal(d({}, { enabled: false }, { confidence: "INSUFFICIENT_DATA" }).decision, "NO_ACTION");
});

test("an active trader in confirm mode gets a recommendation, never an auto-close", () => {
  const full = d({ activity: active }, { mode: "CONFIRM_IF_ACTIVE" });
  assert.deepEqual([full.decision, full.suggestedAction, full.suggestedClosePercent], ["RECOMMEND_CLOSE", "CLOSE_FULL", 100]);
  const part = d({ activity: active }, { mode: "CONFIRM_IF_ACTIVE", closeType: "PARTIAL", partialClosePercent: 40 });
  assert.deepEqual([part.decision, part.suggestedAction, part.suggestedClosePercent], ["RECOMMEND_PARTIAL_CLOSE", "CLOSE_PARTIAL", 40]);
});

test("close type TIGHTEN never becomes a close", () => {
  for (const [over, s] of [
    [{ activity: active }, { mode: "CONFIRM_IF_ACTIVE" as const }],
    [{}, {}],
    [{ paperOnlyLock: true }, {}],
  ] as const) {
    const out = d(over, { ...s, closeType: "TIGHTEN" });
    assert.equal(out.decision, "ALERT_ONLY", "before: RECOMMEND_PARTIAL_CLOSE / AUTO_CLOSE_ELIGIBLE at 0%");
    assert.equal(out.suggestedAction, "TIGHTEN_STOP");
    assert.equal(out.suggestedClosePercent, null);
  }
});

test("paper and live locks block an otherwise eligible close", () => {
  assert.deepEqual([d({ paperOnlyLock: true }).decision, d({ paperOnlyLock: true }).blockedReason], ["BLOCKED", "BLOCKED_BY_PAPER_LOCK"]);
  assert.deepEqual([d({ liveLocked: true }).decision, d({ liveLocked: true }).blockedReason], ["BLOCKED", "LIVE_LOCKED"]);
});
