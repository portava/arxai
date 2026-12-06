import type { EconomicEvent } from "./economicEvents.js";
import { currenciesForSymbol } from "./calendarSymbolMap.js";

export interface NewsRisk {
  symbol: string;
  riskLevel: "none" | "low" | "medium" | "high";
  blockTrading: boolean;
  minutesUntilEvent: number | null;
  affectedSymbols: string[];
  reason: string;
  upcomingEvent: EconomicEvent | null;
  /**
   * Whether this verdict was derived from a KNOWN event set.
   *
   * `true`  — a connected calendar supplied the events (an empty list is then a
   *           real "no events in window" read), or the symbol is synthetic and
   *           genuinely unaffected by macro news.
   * `false` — no calendar provider is configured/reachable, so news risk is
   *           UNKNOWN. `riskLevel:"none"` on a `false` read means "we cannot
   *           see", NOT "clear" — never gate or reassure on it.
   */
  calendarAvailable: boolean;
}


const SYNTHETIC = new Set([
  "Volatility 75 Index",
  "Volatility 75 1s Index",
  "Volatility 25 1s Index",
]);

/** Whether `symbol` is a synthetic index — genuinely unaffected by macro news. */
export function isSyntheticNewsSymbol(symbol: string): boolean {
  return SYNTHETIC.has(symbol);
}

/**
 * The honest "we cannot see the calendar" verdict. Carries no countdown, no
 * event and never blocks — the caller has NO event set, so any verdict beyond
 * "unknown" would be invented.
 */
export function newsRiskUnavailable(symbol: string, reason: string): NewsRisk {
  if (SYNTHETIC.has(symbol)) return scoreNewsRisk(symbol, []);
  return {
    symbol,
    riskLevel: "none",
    blockTrading: false,
    minutesUntilEvent: null,
    affectedSymbols: [],
    reason,
    upcomingEvent: null,
    calendarAvailable: false,
  };
}

/**
 * Score news risk for `symbol` against a KNOWN event set.
 *
 * `events` is REQUIRED and must come from a connected calendar (pass `[]` for a
 * connected-but-empty window). There is deliberately no default: the earlier
 * default pulled from the mock generator, so every caller that omitted the
 * argument received a fabricated FOMC/CPI/NFP schedule and could emit a
 * real-looking "trading blocked in 23m" verdict on an unconfigured deployment.
 * Callers with no provider must use `newsRiskUnavailable` (or the
 * newsRiskResolver) instead.
 */
const RISK_RANK: Record<NewsRisk["riskLevel"], number> = { none: 0, low: 1, medium: 2, high: 3 };

/** The verdict one event alone implies, `m` minutes from now (negative = past). */
function verdictFor(impact: EconomicEvent["impact"], m: number): { riskLevel: NewsRisk["riskLevel"]; blockTrading: boolean } {
  if (impact === "high") {
    if (m >= -15 && m <= 30) return { riskLevel: "high", blockTrading: true };
    if (m <= 90) return { riskLevel: "medium", blockTrading: false };
  } else if (impact === "medium") {
    if (m >= -5 && m <= 10) return { riskLevel: "medium", blockTrading: true };
  }
  return { riskLevel: "low", blockTrading: false };
}

export function scoreNewsRisk(symbol: string, events: EconomicEvent[]): NewsRisk {
  if (SYNTHETIC.has(symbol)) {
    return {
      symbol,
      riskLevel: "none",
      blockTrading: false,
      minutesUntilEvent: null,
      affectedSymbols: [],
      reason: "Synthetic volatility indices are unaffected by real-world news.",
      upcomingEvent: null,
      calendarAvailable: true,
    };
  }

  // Same symbol → currency rule as the radar / Truth path. A private 13-symbol
  // table here left CADJPY, EURAUD, GER30, BTCUSD … with no currencies, so a
  // HIGH CAD event 10m away read "No relevant high-impact news" for CADJPY.
  const currencies = currenciesForSymbol(symbol);
  const now = Date.now();

  const relevant = events.filter((e) =>
    currencies.includes(e.currency) || e.affectedMarkets.includes(symbol),
  );

  // Judge EVERY relevant event and keep the most severe verdict. Picking the
  // nearest event first let a LOW event 2m away hide a HIGH release 10m away
  // (no block, "proceed with caution"). Ties keep the nearest event, so the
  // reported countdown is unchanged whenever severity does not differ.
  let nearest: EconomicEvent | null = null;
  let nearestMinutes = Infinity;
  let riskLevel: NewsRisk["riskLevel"] = "none";
  let blockTrading = false;
  for (const e of relevant) {
    // A date-only event has no release time: its midnight sentinel is not a
    // time to count down to, so it never drives a minutes-to-event verdict.
    if (e.timePrecision === "date") continue;
    const diff = (new Date(e.eventTime).getTime() - now) / 60000;
    if (!(diff > -15)) continue;
    const v = verdictFor(e.impact, diff);
    const better = nearest === null
      || Number(v.blockTrading) > Number(blockTrading)
      || (v.blockTrading === blockTrading && RISK_RANK[v.riskLevel] > RISK_RANK[riskLevel])
      || (v.blockTrading === blockTrading && v.riskLevel === riskLevel && Math.abs(diff) < Math.abs(nearestMinutes));
    if (better) {
      nearest = e;
      nearestMinutes = diff;
      riskLevel = v.riskLevel;
      blockTrading = v.blockTrading;
    }
  }

  if (!nearest) {
    return {
      symbol,
      riskLevel: "none",
      blockTrading: false,
      minutesUntilEvent: null,
      affectedSymbols: [],
      reason: "No relevant high-impact news in window.",
      upcomingEvent: null,
      calendarAvailable: true,
    };
  }

  const m = nearestMinutes;
  return {
    symbol,
    riskLevel,
    blockTrading,
    minutesUntilEvent: Math.round(m),
    affectedSymbols: nearest.affectedMarkets,
    reason: blockTrading
      ? `${nearest.impact.toUpperCase()} impact ${nearest.title} ${m >= 0 ? `in ${Math.round(m)}m` : `${Math.abs(Math.round(m))}m ago`} — trading blocked for ${symbol}.`
      : `${nearest.impact.toUpperCase()} impact ${nearest.title} ${m >= 0 ? `in ${Math.round(m)}m` : `${Math.abs(Math.round(m))}m ago`} — proceed with caution.`,
    upcomingEvent: nearest,
    calendarAvailable: true,
  };
}
