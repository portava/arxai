// Hand-built market contexts for the pure scanner engines (no provider I/O).
import type { MarketContext, TimeframeContext, Timeframe } from "../contextBuilder.js";

const ALL: Timeframe[] = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];

export function emptyTf(tf: Timeframe): TimeframeContext {
  return {
    timeframe: tf, available: false, source: "test", asOf: null, candleCount: 0,
    lastClose: null, trendDirection: "UNKNOWN", trendStrengthScore: null,
    atr: null, swingHigh: null, swingLow: null, rangeHigh: null, rangeLow: null,
    supportLevels: [], resistanceLevels: [],
  };
}

export function tf(timeframe: Timeframe, o: Partial<TimeframeContext> = {}): TimeframeContext {
  return {
    timeframe, available: true, source: "test", asOf: "2026-12-06T00:00:00Z", candleCount: 50,
    lastClose: 108, trendDirection: "UP", trendStrengthScore: 70, atr: 1,
    swingHigh: 110, swingLow: 100, rangeHigh: 112, rangeLow: 98,
    priorRangeHigh: 112, priorRangeLow: 98, recentHigh: 109, recentLow: 107,
    supportLevels: [101, 99], resistanceLevels: [111, 113],
    ...o,
  };
}

export function ctxOf(price: number | null, frames: Partial<Record<Timeframe, TimeframeContext>>): MarketContext {
  const timeframes = Object.fromEntries(ALL.map((t) => [t, frames[t] ?? emptyTf(t)])) as Record<Timeframe, TimeframeContext>;
  const available = ALL.filter((t) => timeframes[t].available);
  return {
    symbol: "EURUSD", source: "test", builtAtIso: new Date().toISOString(), asOf: null,
    currentPrice: price, bid: null, ask: null, spread: null,
    freshness: "REALTIME", session: "LONDON", timeframes,
    dataQuality: {
      hasQuote: price != null, hasAnyCandles: available.length > 0,
      timeframesAvailable: available, timeframesMissing: ALL.filter((t) => !available.includes(t)),
      missing: [], quality: available.length === 0 ? "insufficient" : available.length >= 2 ? "good" : "partial",
    },
  } as MarketContext;
}
