// Market classifier, key levels and trade context (pure; hand-built contexts).
// Run in test:fast-unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../classifier.js";
import { computeKeyLevels } from "../keyLevels.js";
import { buildTradeContext } from "../tradeContext.js";
import { ctxOf, tf } from "./scannerContext.fixture.js";

test("an uptrend trading inside its range with no breakout attempt is not a 'Failed breakout'", () => {
  // Price 108 sits under the 20-bar high 112 (as almost every candle does) and
  // the last 3 candles never traded above the prior range.
  const ctx = ctxOf(108, { M15: tf("M15"), H4: tf("H4") });
  const c = classify(ctx);
  assert.notEqual(c.label, "Failed breakout");
  assert.equal(c.label, "Healthy pullback");
});

test("the downtrend mirror is not a 'Failed breakout' either", () => {
  const down = { trendDirection: "DOWN" as const, lastClose: 102, swingHigh: 110, swingLow: 100,
    rangeHigh: 112, rangeLow: 98, priorRangeHigh: 112, priorRangeLow: 98, recentHigh: 103, recentLow: 101 };
  const c = classify(ctxOf(102, { M15: tf("M15", down), H4: tf("H4", down) }));
  assert.notEqual(c.label, "Failed breakout");
});

test("a real failed breakout (recent candle above the prior range, close and price back inside) is labelled", () => {
  const ctx = ctxOf(109, { M15: tf("M15", { lastClose: 109, rangeHigh: 111.5, priorRangeHigh: 110, recentHigh: 111.5 }), H4: tf("H4") });
  assert.equal(classify(ctx).label, "Failed breakout");
  const down = { trendDirection: "DOWN" as const, lastClose: 101, swingHigh: 110, swingLow: 100,
    rangeLow: 98.5, priorRangeLow: 100, recentLow: 98.5, rangeHigh: 112, priorRangeHigh: 112, recentHigh: 102 };
  assert.equal(classify(ctxOf(101, { M15: tf("M15", down), H4: tf("H4", down) })).label, "Failed breakout");
});

test("a context without prior-range fields never claims a failed breakout", () => {
  const ctx = ctxOf(109, { M15: tf("M15", { lastClose: 109, priorRangeHigh: undefined, recentHigh: undefined }), H4: tf("H4") });
  assert.notEqual(classify(ctx).label, "Failed breakout");
});

test("the fakeout explanation matches its condition (price past the range, no close beyond it)", () => {
  const ctx = ctxOf(113, { M15: tf("M15", { lastClose: 111 }), H4: tf("H4") });
  const c = classify(ctx);
  assert.equal(c.label, "Possible fakeout");
  assert.doesNotMatch(c.explanation, /closed back inside/);
  assert.ok(!c.evidence.some((e) => /closed back inside/.test(e)));
});

test("other labels: insufficient, chop, reversal risk, breakout holding, continuation", () => {
  assert.equal(classify(ctxOf(null, { M15: tf("M15") })).label, "Data insufficient");
  assert.equal(classify(ctxOf(100, {})).label, "Data insufficient");
  const chop = classify(ctxOf(100, { M15: tf("M15", { trendDirection: "FLAT", trendStrengthScore: 10, rangeHigh: 100.1, rangeLow: 99.9, swingHigh: 100.05, swingLow: 99.95, lastClose: 100 }) }));
  assert.equal(chop.label, "Choppy / no clear edge");
  const rev = classify(ctxOf(99, { M15: tf("M15", { lastClose: 99.5 }), H4: tf("H4", { trendDirection: "DOWN" }) }));
  assert.equal(rev.label, "Reversal risk rising");
  assert.equal(rev.scores.reversalRiskScore, 90);
  const brk = classify(ctxOf(114, { M15: tf("M15", { lastClose: 113.5, rangeHigh: 112 }), H4: tf("H4") }));
  assert.equal(brk.label, "Breakout holding");
  const cont = classify(ctxOf(112.3, { M15: tf("M15", { lastClose: 112.4, rangeHigh: 112, swingLow: 111 }), H4: tf("H4") }));
  assert.equal(cont.label, "Strong continuation");
  assert.equal(cont.primaryTimeframe, "M15");
  assert.equal(cont.htfTimeframe, "H4");
});

test("key levels: BUY invalidates at the swing low, SELL at the swing high; 1R protect level", () => {
  const ctx = ctxOf(108, { M15: tf("M15"), H4: tf("H4") });
  const classification = classify(ctx);
  const buy = computeKeyLevels({ side: "BUY", entryPrice: 105, currentPrice: 108, stopLoss: 103, takeProfit: 115, ctx, classification });
  assert.equal(buy.available, true);
  assert.equal(buy.invalidationLevel, 100);
  assert.equal(buy.nearestResistance, 110);
  assert.equal(buy.nearestSupport, 101);
  assert.equal(buy.continuationLevel, 110);
  assert.equal(buy.protectProfitLevel, 107);
  assert.equal(buy.breakoutLevel, 112);
  assert.equal(buy.keyLevelToWatch, 110);
  const sell = computeKeyLevels({ side: "SELL", entryPrice: 110, currentPrice: 108, stopLoss: 112, takeProfit: 100, ctx, classification });
  assert.equal(sell.invalidationLevel, 110);
  assert.equal(sell.continuationLevel, 101);
  assert.equal(sell.protectProfitLevel, 108);
  assert.equal(sell.breakoutLevel, 98);
});

test("key levels without candles keep only the trade's own levels", () => {
  const ctx = ctxOf(108, {});
  const kl = computeKeyLevels({ side: "BUY", entryPrice: 105, currentPrice: 108, stopLoss: 103, takeProfit: 115, ctx, classification: classify(ctx) });
  assert.equal(kl.available, false);
  assert.equal(kl.invalidationLevel, 103);
  assert.equal(kl.keyLevelToWatch, 103);
  assert.equal(kl.nearestSupport, null);
});

function tradeCtx(o: { side?: "BUY" | "SELL"; pnl?: number | null; peak?: number | null; price?: number; htf?: "UP" | "DOWN" }) {
  const price = o.price ?? 108;
  const ctx = ctxOf(price, { M15: tf("M15"), H4: tf("H4", { trendDirection: o.htf ?? "UP" }) });
  const classification = classify(ctx);
  const side = o.side ?? "BUY";
  const keyLevels = computeKeyLevels({ side, entryPrice: 105, currentPrice: price, stopLoss: 103, takeProfit: 115, ctx, classification });
  return buildTradeContext({ side, entryPrice: 105, currentPrice: price, stopLoss: 103, takeProfit: 115, ctx, classification, keyLevels,
    unrealizedPnl: o.pnl === undefined ? 30 : o.pnl, peakPnl: o.peak === undefined ? 40 : o.peak });
}

test("trade context: an unknown P&L is not read as zero (no invented exit review)", () => {
  const r = tradeCtx({ pnl: null, peak: 40 });
  assert.notEqual(r.tradeLabel, "Exit review recommended");
  assert.notEqual(r.tradeLabel, "Profit protection needed");
  assert.equal(r.tradeLabel, "Trade still valid");
});

test("trade context: known fades still raise profit protection / exit review", () => {
  assert.equal(tradeCtx({ pnl: 10, peak: 40 }).tradeLabel, "Profit protection needed");
  assert.equal(tradeCtx({ pnl: -5, peak: 40 }).tradeLabel, "Exit review recommended");
  assert.equal(tradeCtx({ pnl: null, peak: null }).tradeLabel, "Trade still valid");
});

test("trade context: alignment, fighting, invalidation near and no-data", () => {
  assert.equal(tradeCtx({}).trendAlignment, "ALIGNED");
  const fight = tradeCtx({ side: "SELL", peak: null, pnl: null });
  assert.equal(fight.trendAlignment, "FIGHTING");
  assert.equal(fight.tradeLabel, "Trade fighting trend");
  assert.match(fight.bearishScenario, /holds below/);
  assert.equal(tradeCtx({ htf: "DOWN", peak: null }).trendAlignment, "NEUTRAL");
  assert.equal(tradeCtx({ price: 100.3, peak: null }).tradeLabel, "Trade invalidation near");
  const ctx = ctxOf(null, {});
  const none = buildTradeContext({ side: "BUY", entryPrice: 1, currentPrice: null, stopLoss: null, takeProfit: null, ctx,
    classification: classify(ctx), keyLevels: computeKeyLevels({ side: "BUY", entryPrice: 1, currentPrice: null, stopLoss: null, takeProfit: null, ctx, classification: classify(ctx) }) });
  assert.equal(none.tradeLabel, "Data insufficient");
  assert.equal(none.trendAlignment, "UNKNOWN");
});
