import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateBacktest, type BacktestCandle } from "@workspace/domain/backtest";

// 50 flat lookback bars, then an entry bar, then the bar under test.
function series(entryClose: number, next: Omit<BacktestCandle, "time">): BacktestCandle[] {
  const flat = Array.from({ length: 51 }, (_, i) => {
    const c = i === 50 ? entryClose : 100;
    return { time: new Date(i * 60_000).toISOString(), open: c, high: c + 0.01, low: c - 0.01, close: c };
  });
  return [...flat, { time: new Date(51 * 60_000).toISOString(), ...next }];
}
const once = (direction: "BUY" | "SELL", stopLoss: number, takeProfit: number) =>
  (w: BacktestCandle[], i: number) => i === 50
    ? { direction, entryPrice: w.at(-1)!.close, stopLoss, takeProfit, confidence: 1, strategy: "fixture" }
    : { direction: "WAIT" as const, entryPrice: 0, stopLoss: 0, takeProfit: 0, confidence: 0, strategy: "fixture" };

test("BUY: a bar that opens below the stop fills at the open, not the stop", () => {
  const r = simulateBacktest("T", series(100, { open: 95, high: 96, low: 94, close: 95 }), once("BUY", 98, 104), 0);
  assert.equal(r.trades[0]!.result, "LOSS");
  assert.equal(r.trades[0]!.exitPrice, 95);
  assert.equal(r.trades[0]!.profitLoss, -5);
});
test("SELL: a bar that opens above the stop fills at the open, not the stop", () => {
  const r = simulateBacktest("T", series(100, { open: 106, high: 107, low: 105, close: 106 }), once("SELL", 102, 96), 0);
  assert.equal(r.trades[0]!.result, "LOSS");
  assert.equal(r.trades[0]!.exitPrice, 106);
  assert.equal(r.trades[0]!.profitLoss, -6);
});
test("a stop touched inside the bar (no gap) still fills at the stop", () => {
  const r = simulateBacktest("T", series(100, { open: 99.5, high: 100, low: 97, close: 97.5 }), once("BUY", 98, 104), 0);
  assert.equal(r.trades[0]!.exitPrice, 98);
});
test("a favourable gap through the target gets no improvement; dual touch chooses the stop", () => {
  const up = simulateBacktest("T", series(100, { open: 110, high: 111, low: 109, close: 110 }), once("BUY", 98, 104), 0);
  assert.equal(up.trades[0]!.result, "WIN"); assert.equal(up.trades[0]!.exitPrice, 104);
  const both = simulateBacktest("T", series(100, { open: 100, high: 105, low: 97, close: 100 }), once("BUY", 98, 104), 0);
  assert.equal(both.trades[0]!.result, "LOSS"); assert.equal(both.trades[0]!.exitPrice, 98);
});
