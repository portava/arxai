// Trade-intelligence scoring and the smart exit plan (pure). Run in test:fast-unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeTradeIntelligence, type Candle } from "../scoring.js";
import { computeExitPlan, type ExitPlanInput } from "../exitPlan.js";

const pips = (symbol: string, side: "BUY" | "SELL", entry: number, current: number) =>
  computeTradeIntelligence({ side, entryPrice: entry, currentPrice: current, stopLoss: null, takeProfit: null, unrealizedPnl: 1, symbol }).derived.pnlPips;

test("pnlPips sizes only FX pairs as pips; gold is not a 4-decimal currency pair", () => {
  assert.equal(pips("EURUSD", "BUY", 1.1, 1.101), 10);
  assert.equal(pips("USDJPY", "SELL", 150.5, 150), 50);
  assert.equal(pips("EURUSD.m", "BUY", 1.1, 1.101), 10);          // broker suffix
  assert.equal(pips("XAUUSD", "BUY", 2000, 2010), 10);            // was 100000
  assert.equal(pips("BTCUSD", "BUY", 60000, 60100), 100);
  assert.equal(pips("US30", "BUY", 39000, 39050), 50);
});

test("scoring without candles: P&L-only scores, missing inputs listed, honest label", () => {
  const s = computeTradeIntelligence({ side: "BUY", entryPrice: 100, currentPrice: 101, stopLoss: 99, takeProfit: 104,
    unrealizedPnl: 10, peakPnl: 40, symbol: "XAUUSD" });
  assert.equal(s.derived.profitGivebackPercent, 75);
  assert.equal(s.scores.continuationScore, null);
  assert.deepEqual(s.dataQuality.missing, ["candlesM15"]);
  assert.equal(s.recommendedAction, "CLOSE_CONSIDERATION");
  const none = computeTradeIntelligence({ side: "BUY", entryPrice: null, currentPrice: null, stopLoss: null, takeProfit: null, unrealizedPnl: null });
  assert.equal(none.recommendedAction, "NO_ACTION_DATA_INSUFFICIENT");
  const pnlOnly = computeTradeIntelligence({ side: "BUY", entryPrice: null, currentPrice: null, stopLoss: null, takeProfit: null, unrealizedPnl: -3 });
  assert.equal(pnlOnly.recommendedAction, "WATCH_CLOSELY");
});

test("scoring with candles: trade-relative continuation and wick fakeout", () => {
  const up: Candle[] = Array.from({ length: 20 }, (_, i) => ({ t: i, o: 100 + i - 0.2, h: 100 + i + 0.3, l: 100 + i - 0.3, c: 100 + i }));
  const buy = computeTradeIntelligence({ side: "BUY", entryPrice: 105, currentPrice: 119, stopLoss: 100, takeProfit: 130,
    unrealizedPnl: 14, peakPnl: 14, candlesM15: up, symbol: "US30" });
  assert.equal(buy.scores.continuationScore, 90);
  assert.equal(buy.label, "Strong continuation");
  const sell = computeTradeIntelligence({ side: "SELL", entryPrice: 125, currentPrice: 119, stopLoss: 130, takeProfit: 100,
    unrealizedPnl: 6, candlesM15: up, symbol: "US30" });
  assert.equal(sell.scores.continuationScore, 20);
  assert.equal(sell.scores.reversalRiskScore, 70);
  const wick = [...up.slice(0, 19), { t: 19, o: 119, h: 125, l: 118.9, c: 119.2 }];
  const fk = computeTradeIntelligence({ side: "BUY", entryPrice: 118, currentPrice: 119.2, stopLoss: 110, takeProfit: 130,
    unrealizedPnl: 1, candlesM15: wick, symbol: "US30" });
  assert.ok(fk.scores.fakeoutRiskScore! >= 60);
  assert.equal(fk.label, "Possible fakeout");
});

function plan(o: Partial<ExitPlanInput> & { side: "BUY" | "SELL" }): ReturnType<typeof computeExitPlan> {
  const entry = o.entryPrice ?? 100;
  const scoring = computeTradeIntelligence({ side: o.side, entryPrice: entry, currentPrice: o.currentPrice ?? entry,
    stopLoss: o.stopLoss ?? null, takeProfit: o.takeProfit ?? null, unrealizedPnl: o.unrealizedPnl ?? 0, symbol: "EURUSD" });
  return computeExitPlan({
    symbol: "EURUSD", entryPrice: entry, currentPrice: entry, stopLoss: null, takeProfit: null,
    unrealizedPnl: 0, peakPnl: null, mae: null, ageMinutes: null,
    prefs: { style: "intraday", exitStyle: "balanced", sensitivity: "balanced", profitGivebackPercent: 35,
      maxHoldTimeMinutes: 240, partialClosePreference: "ask", moveStopToBreakevenPref: "off", trailStopPref: "off" },
    scoring, ...o,
  });
}

test("a SELL continuation trigger says 'below', a BUY one 'above'", () => {
  const sell = plan({ side: "SELL", entryPrice: 1.1, stopLoss: 1.102, takeProfit: 1.094 });
  assert.equal(sell.continuationLevel, 1.097);
  assert.match(sell.continuationTrigger, /holds below 1\.097 for SELL/);
  const buy = plan({ side: "BUY", entryPrice: 1.1, stopLoss: 1.098, takeProfit: 1.106 });
  assert.match(buy.continuationTrigger, /holds above 1\.103 for BUY/);
});

test("custom style uses the user's own max hold time for the time warning", () => {
  const prefs = { style: "custom", exitStyle: "balanced", sensitivity: "balanced", profitGivebackPercent: 35,
    maxHoldTimeMinutes: 60, partialClosePreference: "ask", moveStopToBreakevenPref: "off", trailStopPref: "off" };
  const p = plan({ side: "BUY", ageMinutes: 70, prefs });
  assert.ok(p.timeWarning, "70m on a 60m custom window should warn");
  assert.match(p.timeWarning!, /~60m/);
  assert.equal(plan({ side: "BUY", ageMinutes: 70 }).timeWarning, null);   // intraday: 240m
});

test("exit plan levels only with entry+SL+TP; trail after 1R; efficiency labels", () => {
  const partial = plan({ side: "BUY", entryPrice: 100, stopLoss: 99 });
  assert.equal(partial.dataQuality.canDeriveLevels, false);
  assert.equal(partial.protectProfitLevel, null);
  const prefs = { style: "intraday", exitStyle: "conservative", sensitivity: "balanced", profitGivebackPercent: 35,
    maxHoldTimeMinutes: 240, partialClosePreference: "off", moveStopToBreakevenPref: "off", trailStopPref: "after_1r" };
  const full = plan({ side: "BUY", entryPrice: 100, stopLoss: 98, takeProfit: 106, currentPrice: 103, unrealizedPnl: 30, peakPnl: 30, prefs });
  assert.equal(full.invalidationLevel, 98);
  assert.equal(full.protectProfitLevel, 102);
  assert.equal(full.conservativeExitLevel, 101.5);
  assert.equal(full.partialCloseLevel, null);
  assert.equal(full.trailStopLevel, 102);
  assert.match(full.explanation, /reward is ~3R/);
  const losing = plan({ side: "BUY", entryPrice: 100, stopLoss: 98, takeProfit: 106, currentPrice: 99, unrealizedPnl: -10, mae: -20, ageMinutes: 400 });
  assert.ok(losing.tradeEfficiencyScore! < 25);
  assert.equal(losing.efficiencyLabel, "Exit review recommended");
  assert.match(losing.timeWarning!, /Well past/);
});
