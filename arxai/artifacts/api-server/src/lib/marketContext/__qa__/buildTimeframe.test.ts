// Per-timeframe context from real candles (pure; no provider). Run in test:fast-unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTf } from "../contextBuilder.js";
import { classify } from "../classifier.js";
import { ctxOf } from "./scannerContext.fixture.js";

type C = { t: string; o: number; h: number; l: number; c: number; v: number };
const bar = (i: number, c: number, wick = 0.4): C => ({ t: new Date(i * 900_000).toISOString(), o: c - 0.1, h: c + wick, l: c - wick, c, v: 0 });

test("buildTf exposes the prior 20-bar range and the last-3-bar extremes", () => {
  const candles = Array.from({ length: 30 }, (_, i) => bar(i, 100 + i * 0.5));
  const t = buildTf("M15", "test", null, candles);
  assert.equal(t.available, true);
  assert.equal(t.trendDirection, "UP");
  assert.equal(t.rangeHigh, 114.9);           // last candle's high
  assert.equal(t.priorRangeHigh, 113.4);      // high of candle 26 (before the last 3)
  assert.equal(t.priorRangeLow, 103.1);       // low of candle 7
  assert.equal(t.recentHigh, 114.9);
  assert.equal(t.recentLow, 113.1);
  assert.ok(t.atr != null && t.atr > 0);
});

test("a steady uptrend pulling back inside its range is not classed as a failed breakout", () => {
  // 30 rising bars, then 3 bars easing back: no candle traded above the prior range.
  const up = Array.from({ length: 30 }, (_, i) => bar(i, 100 + i * 0.5));
  const easing = [bar(30, 114.0), bar(31, 113.6), bar(32, 113.3)];
  const m15 = buildTf("M15", "test", null, [...up, ...easing]);
  assert.ok(m15.recentHigh! <= m15.priorRangeHigh!);
  const label = classify(ctxOf(113.3, { M15: m15, H4: buildTf("H4", "test", null, up) })).label;
  assert.notEqual(label, "Failed breakout");
});

test("a spike above the prior range that closes back inside is classed as a failed breakout", () => {
  const up = Array.from({ length: 30 }, (_, i) => bar(i, 100 + i * 0.5));
  const spike = [bar(30, 114.2, 0.3), { t: new Date(31 * 900_000).toISOString(), o: 114.2, h: 116.5, l: 113.6, c: 113.8, v: 0 }, bar(32, 113.7, 0.3)];
  const m15 = buildTf("M15", "test", null, [...up, ...spike]);
  assert.ok(m15.recentHigh! > m15.priorRangeHigh!);
  const label = classify(ctxOf(113.7, { M15: m15, H4: buildTf("H4", "test", null, up) })).label;
  assert.equal(label, "Failed breakout");
});

test("too few candles leaves the timeframe unavailable and the new fields null", () => {
  const t = buildTf("M5", "test", null, [bar(0, 1), bar(1, 1.1)]);
  assert.equal(t.available, false);
  assert.equal(t.priorRangeHigh, null);
  assert.equal(t.recentLow, null);
});
