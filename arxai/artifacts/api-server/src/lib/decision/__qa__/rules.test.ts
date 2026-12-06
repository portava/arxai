// Decision rule engine end to end over the real pure engines (scoring, exit
// plan, classifier, key levels, trade context). No provider or DB I/O.
// Run in test:fast-unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, type RuleInput, type UserPrefsLike } from "../rules.js";
import { computeTradeIntelligence } from "../../intelligence/scoring.js";
import { computeExitPlan } from "../../intelligence/exitPlan.js";
import { classify } from "../../marketContext/classifier.js";
import { computeKeyLevels } from "../../marketContext/keyLevels.js";
import { buildTradeContext } from "../../marketContext/tradeContext.js";
import type { MarketContext, TimeframeContext } from "../../marketContext/contextBuilder.js";
import { ctxOf, tf } from "../../marketContext/__qa__/scannerContext.fixture.js";

const PREFS: UserPrefsLike = {
  style: "intraday", sensitivity: "balanced", exitStyle: "balanced", profitGivebackPercent: 35,
  partialClosePreference: "ask", moveStopToBreakevenPref: "off", trailStopPref: "off",
};

// A strong, HTF-confirmed DOWN trend: continuation 85, reversal 30.
const DOWN: Partial<TimeframeContext> = {
  trendDirection: "DOWN", trendStrengthScore: 70, lastClose: 100, atr: 1,
  swingHigh: 104, swingLow: 96, rangeHigh: 105, rangeLow: 95,
  priorRangeHigh: 105, priorRangeLow: 95, recentHigh: 101, recentLow: 99.5,
  supportLevels: [97], resistanceLevels: [103],
};

function input(o: {
  side: "BUY" | "SELL"; entry: number; price: number | null; sl: number | null; tp: number | null;
  pnl: number | null; peak?: number | null; ctx: MarketContext; prefs?: UserPrefsLike;
}): RuleInput {
  const prefs = o.prefs ?? PREFS;
  const scoring = computeTradeIntelligence({
    side: o.side, entryPrice: o.entry, currentPrice: o.price, stopLoss: o.sl, takeProfit: o.tp,
    unrealizedPnl: o.pnl, peakPnl: o.peak ?? null, ageMinutes: 30, symbol: "EURUSD", style: "intraday",
  });
  const exitPlan = computeExitPlan({
    symbol: "EURUSD", side: o.side, entryPrice: o.entry, currentPrice: o.price, stopLoss: o.sl, takeProfit: o.tp,
    unrealizedPnl: o.pnl, peakPnl: o.peak ?? null, mae: null, ageMinutes: 30,
    prefs: { ...prefs, maxHoldTimeMinutes: 240 }, scoring,
  });
  const classification = classify(o.ctx);
  const keyLevels = computeKeyLevels({ side: o.side, entryPrice: o.entry, currentPrice: o.price, stopLoss: o.sl, takeProfit: o.tp, ctx: o.ctx, classification });
  const tradeContext = buildTradeContext({ side: o.side, entryPrice: o.entry, currentPrice: o.price, stopLoss: o.sl, takeProfit: o.tp,
    ctx: o.ctx, classification, keyLevels, unrealizedPnl: o.pnl, peakPnl: o.peak ?? null });
  return { side: o.side, symbol: "EURUSD", entryPrice: o.entry, currentPrice: o.price, stopLoss: o.sl, takeProfit: o.tp,
    unrealizedPnl: o.pnl, peakPnl: o.peak ?? null, ageMinutes: 30,
    scoring, exitPlan, ctx: o.ctx, classification, keyLevels, tradeContext, prefs };
}

const downCtx = () => ctxOf(100, { M15: tf("M15", DOWN), H4: tf("H4", DOWN) });

test("a BUY fighting a strong downtrend is not told 'continuation still valid → HOLD'", () => {
  const i = input({ side: "BUY", entry: 100.5, price: 100, sl: 95, tp: 110, pnl: -5, ctx: downCtx() });
  assert.equal(i.tradeContext.trendAlignment, "FIGHTING");
  const d = decide(i);
  assert.notEqual(d.decisionLabel, "Continuation still valid");
  assert.notEqual(d.decisionAction, "HOLD");
  assert.equal(d.decisionLabel, "No clear decision");
  assert.equal(d.requiresConfirmation, true);
});

test("the same downtrend still reads as continuation for an aligned SELL", () => {
  const i = input({ side: "SELL", entry: 99.5, price: 100, sl: 105, tp: 90, pnl: -5, ctx: downCtx() });
  assert.equal(i.tradeContext.trendAlignment, "ALIGNED");
  const d = decide(i);
  assert.equal(d.decisionLabel, "Continuation still valid");
  assert.equal(d.decisionAction, "HOLD");
});

test("a fighting trade is not alarmed by the trend's own reversal risk", () => {
  // Trend DOWN but HTF UP → reversal 60 + 'Failed breakout' would have tripped
  // 'Exit risk rising' for a BUY that the reversal actually favours.
  const ctx = ctxOf(101, {
    M15: tf("M15", { ...DOWN, lastClose: 101, rangeLow: 98.5, priorRangeLow: 100, recentLow: 98.5 }),
    H4: tf("H4", { trendDirection: "UP" }),
  });
  const i = input({ side: "BUY", entry: 101.5, price: 101, sl: 95, tp: 110, pnl: -5, ctx });
  assert.equal(i.classification.label, "Failed breakout");
  assert.notEqual(decide(i).decisionLabel, "Exit risk rising");
});

test("tier 0: nothing to decide on → data insufficient", () => {
  const d = decide(input({ side: "BUY", entry: 100, price: null, sl: null, tp: null, pnl: null, ctx: ctxOf(null, {}) }));
  assert.equal(d.decisionAction, "NO_ACTION_DATA_INSUFFICIENT");
  assert.ok(d.dataQuality.missing.includes("market_context"));
});

test("tier 1/2: invalidation broken, then near", () => {
  const ctx = ctxOf(99.5, { M15: tf("M15", { lastClose: 99.5 }), H4: tf("H4") });
  const broken = decide(input({ side: "BUY", entry: 105, price: 99.5, sl: 95, tp: 115, pnl: -5, ctx }));
  assert.equal(broken.decisionLabel, "Trade invalidated");
  assert.equal(broken.decisionAction, "REVIEW_FULL_CLOSE");
  const nearCtx = ctxOf(100.4, { M15: tf("M15", { lastClose: 100.4 }), H4: tf("H4") });
  const near = decide(input({ side: "BUY", entry: 105, price: 100.4, sl: 95, tp: 115, pnl: -5, ctx: nearCtx }));
  assert.equal(near.decisionLabel, "Trade invalidation near");
});

test("tier 4: profit giveback beyond the user's threshold → protect profit (move-stop when preferred)", () => {
  const ctx = ctxOf(108, { M15: tf("M15"), H4: tf("H4") });
  const base = { side: "BUY" as const, entry: 105, price: 108, sl: 103, tp: 115, pnl: 10, peak: 40, ctx };
  const d = decide(input(base));
  assert.equal(d.decisionLabel, "Protect profit");
  assert.equal(d.decisionAction, "REVIEW_PARTIAL_CLOSE");
  const m = decide(input({ ...base, prefs: { ...PREFS, moveStopToBreakevenPref: "on" } }));
  assert.equal(m.decisionAction, "REVIEW_MOVE_STOP");
});

test("tiers 5–7: close urgency bands and trail/move-stop preferences", () => {
  const ctx = ctxOf(108, { M15: tf("M15"), H4: tf("H4") });
  const i = input({ side: "BUY", entry: 105, price: 108, sl: 103, tp: 115, pnl: 10, ctx });
  const withUrg = (u: number): RuleInput => ({ ...i, scoring: { ...i.scoring, scores: { ...i.scoring.scores, closeUrgencyScore: u } } });
  assert.equal(decide(withUrg(85)).decisionLabel, "Review full close");
  assert.equal(decide(withUrg(65)).decisionLabel, "Review partial close");
  const strong: RuleInput = { ...withUrg(10), scoring: { ...i.scoring, scores: { ...i.scoring.scores, closeUrgencyScore: 10, trendStrengthScore: 70, continuationScore: 70 } } };
  assert.equal(decide({ ...strong, prefs: { ...PREFS, trailStopPref: "on" } }).decisionLabel, "Trail stop review");
  assert.equal(decide({ ...strong, prefs: { ...PREFS, moveStopToBreakevenPref: "on" } }).decisionLabel, "Move stop review");
});

test("tier 3: high reversal + fakeout on an open loss → full-close review; in profit → partial", () => {
  const ctx = ctxOf(108, { M15: tf("M15"), H4: tf("H4") });
  const i = input({ side: "BUY", entry: 109, price: 108, sl: 99, tp: 115, pnl: -2, ctx });
  const risky = (pnl: number): RuleInput => ({ ...i, unrealizedPnl: pnl,
    scoring: { ...i.scoring, scores: { ...i.scoring.scores, reversalRiskScore: 70, fakeoutRiskScore: 70 } } });
  assert.equal(decide(risky(-2)).decisionAction, "REVIEW_FULL_CLOSE");
  assert.equal(decide(risky(3)).decisionAction, "REVIEW_PARTIAL_CLOSE");
});

test("tiers 8, 10, 11: healthy pullback, chop, efficient winner", () => {
  const ctx = ctxOf(108, { M15: tf("M15"), H4: tf("H4") });
  const pull = decide(input({ side: "BUY", entry: 105, price: 108, sl: 99, tp: 115, pnl: 3, ctx }));
  assert.equal(pull.decisionLabel, "Healthy pullback");
  assert.equal(pull.decisionAction, "HOLD");
  const flat = { trendDirection: "FLAT" as const, trendStrengthScore: 10, rangeHigh: 100.1, rangeLow: 99.9, swingHigh: 100.05, swingLow: 99.95, lastClose: 100, atr: 0.05 };
  const chopCtx = ctxOf(100, { M15: tf("M15", flat) });
  const chop = decide(input({ side: "BUY", entry: 100, price: 100, sl: 99, tp: 102, pnl: 0, ctx: chopCtx }));
  assert.equal(chop.decisionLabel, "Hold but monitor");
  const i = input({ side: "BUY", entry: 100, price: 100, sl: 99, tp: 102, pnl: 1, ctx: chopCtx });
  const eff: RuleInput = { ...i, classification: { ...i.classification, scores: { ...i.classification.scores, chopRiskScore: 10 } },
    exitPlan: { ...i.exitPlan, tradeEfficiencyScore: 80 } };
  assert.equal(decide(eff).decisionLabel, "Hold");
});
