// Notification rules and prop-firm alert mapping. Pure; no database.
//
// Before: a prop challenge's DAILY_LOSS and TOTAL_DRAWDOWN violations — the
// two account-level rules whose HARD level fails the challenge — mapped to no
// alert kind, so neither a warning nor a breach was ever notified.
//
// Run: node --import tsx --test src/lib/notifications/__qa__/rulesAndPropAlerts.test.ts (CI: test:fast-unit)

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ruleAADecision, ruleAutopilot, ruleBroker, ruleGovernorEvaluation, ruleImport, ruleLearning,
  ruleMarketData, rulePaperExecution, ruleSystemError,
} from "../rules.js";
import { buildPropFirmAlert, PROP_BLOCK_LANG, PROP_LIVE_LOCK_LANG, PROP_WARNING_LANG, violationToAlertKind } from "../propFirmAlerts.js";

test("governor: live flag and LOCK are CRITICAL safety; pause/caution are risk; loss limit by proximity", () => {
  assert.equal(ruleGovernorEvaluation({ governorId: "g", overallStatus: "OK", liveTradingAllowed: true })?.severity, "CRITICAL");
  const locked = ruleGovernorEvaluation({ governorId: "g", overallStatus: "locked", hardBlocks: [{ code: "DAILY_LOSS", severity: "HARD", message: "m" }] })!;
  assert.deepEqual([locked.type, locked.severity, locked.actionRequired], ["SAFETY", "CRITICAL", true]);
  assert.match(locked.message, /DAILY_LOSS/);
  assert.equal(ruleGovernorEvaluation({ governorId: "g", overallStatus: "WATCH_ONLY" })?.severity, "HIGH");
  assert.equal(ruleGovernorEvaluation({ governorId: "g", overallStatus: "PAPER_CAUTION" })?.severity, "WARNING");
  const m = (dailyPnl: number) => ruleGovernorEvaluation({ governorId: "g", overallStatus: "OK", metrics: { dailyPnl, dailyLossLimit: 100 } });
  assert.equal(m(-100)?.severity, "CRITICAL");
  assert.equal(m(-80)?.severity, "HIGH");
  assert.equal(m(-50), null);
  assert.equal(ruleGovernorEvaluation({ governorId: "g", overallStatus: "OK" }), null);
});

test("event rules: severity, type and a stable dedupe key per source event", () => {
  const sl = rulePaperExecution({ paperOrderId: 9, event: "SL_HIT", symbol: "EURUSD", pnl: -12 });
  assert.deepEqual([sl.type, sl.severity, sl.dedupeKey], ["TRADE", "WARNING", "EE:SL_HIT:9"]);
  assert.match(sl.message, /P&L -12/);
  assert.deepEqual([ruleAutopilot({ cycleId: "c", event: "PAUSED_BY_GOVERNOR" }).type, ruleAutopilot({ cycleId: "c", event: "DAILY_LOSS_STOP" }).type], ["SAFETY", "RISK"]);
  assert.equal(ruleLearning({ learningEventId: 1, event: "REPEATED_MISTAKE_RISING", tag: "fomo", count: 4 }).dedupeKey, "CC:REPEATED:fomo:ALL");
  assert.equal(ruleImport({ importId: "i", status: "rejected", errors: ["bad"] })?.severity, "HIGH");
  assert.equal(ruleImport({ importId: "i", status: "UNKNOWN" }), null);
  assert.equal(ruleBroker({ event: "UNSAFE_MODE_REJECTED", brokerModeEnv: "live" })?.severity, "CRITICAL");
  assert.equal(ruleBroker({ event: "SNAPSHOT_CREATED" }), null, "no snapshot id, no alert");
  const a = ruleMarketData({ symbol: "XAUUSD", event: "WIDE_SPREAD", spread: 40, ts: new Date(0) });
  const b = ruleMarketData({ symbol: "XAUUSD", event: "WIDE_SPREAD", spread: 41, ts: new Date(299_999) });
  const c = ruleMarketData({ symbol: "XAUUSD", event: "WIDE_SPREAD", spread: 41, ts: new Date(300_000) });
  assert.equal(a.dedupeKey, b.dedupeKey, "same 5-minute bucket folds");
  assert.notEqual(a.dedupeKey, c.dedupeKey);
  assert.equal(ruleSystemError({ source: "LL", message: "x".repeat(500) }).message.length, 300);
});

test("decision HOLD: missing data → DATA warning; high risk → RISK warning; a trade → nothing", () => {
  assert.equal(ruleAADecision({ decisionId: 1, shouldTrade: false, reason: "market data stale" })?.type, "DATA");
  assert.equal(ruleAADecision({ decisionId: 1, shouldTrade: false, riskScore: 75 })?.type, "RISK");
  assert.equal(ruleAADecision({ decisionId: 1, shouldTrade: false, riskScore: 0.8 })?.type, "RISK");
  assert.equal(ruleAADecision({ decisionId: 1, shouldTrade: false, riskScore: 20 }), null);
  assert.equal(ruleAADecision({ decisionId: 1, shouldTrade: true, reason: "risk ok" }), null);
});

test("prop violations map to alert kinds, account-level failures included", () => {
  const k = (type: string, severity: "INFO" | "WARN" | "HARD") => violationToAlertKind({ type, severity });
  assert.equal(k("DAILY_LOSS", "HARD"), "DAILY_LOSS_BREACH", "before: null — no alert");
  assert.equal(k("DAILY_LOSS", "WARN"), "DAILY_LOSS_WARN", "before: null");
  assert.equal(k("TOTAL_DRAWDOWN", "HARD"), "TOTAL_DRAWDOWN_BREACH", "before: null");
  assert.equal(k("TOTAL_DRAWDOWN", "WARN"), "TOTAL_DRAWDOWN_WARN", "before: null");
  assert.equal(k("DAILY_LOSS", "INFO"), null);
  assert.equal(k("TRAILING_DRAWDOWN", "HARD"), "TRAILING_DRAWDOWN_BREACH");
  // Per-trade rules: the evaluator's WARN means the limit was exceeded.
  assert.equal(k("MAX_RISK_PER_TRADE", "WARN"), "MAX_RISK_PER_TRADE_BREACH");
  assert.equal(k("MAX_POSITION_SIZE", "INFO"), "MAX_POSITION_SIZE_WARN");
  assert.equal(k("MAX_OPEN_TRADES", "INFO"), null);
  assert.equal(k("OVERTRADING", "WARN"), null);
});

test("prop alerts carry the verbatim language, CRITICAL breaches and a per-user key", () => {
  const breach = buildPropFirmAlert("DAILY_LOSS_BREACH", { challengeId: 7, ruleChecked: "DAILY_LOSS", detail: "6% > 5%", userId: 3 });
  assert.deepEqual([breach.type, breach.severity, breach.title], ["RISK", "CRITICAL", "Daily loss limit breached"]);
  assert.equal(breach.message, `${PROP_WARNING_LANG} 6% > 5% ${PROP_LIVE_LOCK_LANG}`);
  assert.match(breach.dedupeKey, /^LL:PROP:u3:DAILY_LOSS_BREACH:7:DAILY_LOSS:/);
  assert.notEqual(breach.dedupeKey, buildPropFirmAlert("DAILY_LOSS_BREACH", { challengeId: 7, ruleChecked: "DAILY_LOSS", userId: 4 }).dedupeKey);
  assert.equal(buildPropFirmAlert("TOTAL_DRAWDOWN_BREACH", { challengeId: 7, ruleChecked: "TOTAL_DRAWDOWN", userId: 3 }).severity, "CRITICAL");
  const block = buildPropFirmAlert("PAPER_ACTION_BLOCKED", { challengeId: 7, ruleChecked: "X", userId: 3 });
  assert.equal(block.type, "SAFETY");
  assert.ok(block.message.startsWith(`${PROP_BLOCK_LANG} ${PROP_LIVE_LOCK_LANG}`));
});
