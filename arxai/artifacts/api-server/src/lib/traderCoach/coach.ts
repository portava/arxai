// Build II — Trader Coach Engine.
//
// SAFETY (strict freeze):
//   - Coaching/playbook/review/planning ONLY.
//   - NEVER places trades, NEVER calls MT5, NEVER enables canPlaceTrades.
//   - NEVER recommends live trading. liveTradingStatus is hardcoded
//     "DISABLED" and liveTradingAllowed is hardcoded false everywhere.

import { randomUUID } from "node:crypto";
import {
  db,
  paperOrdersTable,
  tradeDecisionLogsTable,
  postTradeDebriefsTable,
  learningEventsTable,
  autopilotCyclesTable,
  performanceDailySnapshotsTable,
  traderCoachReportsTable,
  traderCoachLogsTable,
} from "@workspace/db";
import { listOwnEdges, listOwnMistakes } from "../learning/scopedMemory.js";
import { and, desc, eq, gte } from "drizzle-orm";
import { computeSymbolStats } from "../performanceCC/aggregator.js";
import { evaluateReadiness } from "../readiness/traderReadiness.js";
import { generatePlaybook, type PlaybookUpdateSummary } from "./playbook.js";

export type CoachReportType = "DAILY" | "WEEKLY" | "SESSION" | "PLAYBOOK";

export interface CoachReport {
  coach_report_id: string;
  generated_at: string;
  mode: "PAPER_ONLY";
  liveTradingStatus: "DISABLED";
  reportType: CoachReportType;
  // Truth rule: readiness fields come only from a Risk Governor evaluation.
  // When it could not run they are null (with readinessUnavailableReason) —
  // never 0 / "F" / "NOT_READY", which read as a measured verdict — and the
  // paper/autopilot permissions are unknown (null), not false.
  traderStatus: {
    readinessEvaluated: boolean;
    readinessUnavailableReason: string | null;
    readinessScore: number | null;
    readinessGrade: string | null;
    readinessLevel: string | null;
    governorStatus: string;
    paperTradingAllowed: boolean | null;
    autopilotAllowed: boolean | null;
    liveTradingAllowed: false;
  };
  performanceSummary: {
    totalTrades: number;
    closedTrades: number;
    winRate: number;
    netPnl: number;
    bestSymbol: string | null;
    worstSymbol: string | null;
    bestSetup: string | null;
    weakestSetup: string | null;
    decisionToWinRate: number;
    learningConfidence: number;
  };
  topStrengths: string[];
  topWeaknesses: string[];
  repeatedMistakes: { tag: string; count: number; severity: number; symbol: string; recommendedGuardrail: string }[];
  activeRiskFlags: { code: string; message: string; severity?: string }[];
  currentFocusAreas: string[];
  nextBestActions: string[];
  preSessionChecklist: { id: string; label: string; required: boolean; auto?: boolean }[];
  postSessionReviewQuestions: string[];
  playbookUpdates: PlaybookUpdateSummary[];
  warnings: string[];
  coachingSummary: string;
  generatedBy: "SYSTEM_TRADER_COACH";
  dataSourcesRead: string[];
  missingDataSources: string[];
}

interface Logger {
  info: (m: string, x?: Record<string, unknown>) => void;
  warn: (m: string, x?: Record<string, unknown>) => void;
  error: (m: string, x?: Record<string, unknown>) => void;
}
const NOOP_LOG: Logger = { info: () => {}, warn: () => {}, error: () => {} };

// This coach never reads the caller's account mode, so it must not claim the
// account's live trading is disabled (a LIVE_SHARED user may be armed). It
// can only say what it does itself: review only, no orders.
const LIVE_DISABLED_REMINDER = "Coaching only: this report places no orders and never recommends live execution. It does not show whether your account is armed for live trading — check Account Mode for that.";
const PAPER_MODE_REMINDER = "All guidance applies to PAPER mode only.";

const SAFE_DEFAULT_CHECKLIST: CoachReport["preSessionChecklist"] = [
  { id: "governor_ok", label: "Risk Governor status checked and not LOCKED", required: true, auto: true },
  { id: "daily_loss_ok", label: "Daily paper loss limit not yet hit", required: true, auto: true },
  { id: "no_cooldown", label: "No active per-symbol revenge cooldown", required: true, auto: true },
  { id: "data_quality", label: "Market data quality is GOOD (not DEGRADED/FALLBACK)", required: true, auto: true },
  { id: "spread_ok", label: "Spread is acceptable for the chosen symbol", required: true, auto: false },
  { id: "no_same_symbol_conflict", label: "No conflicting open paper trade on the same symbol", required: true, auto: false },
  { id: "trade_window_good", label: "Trading window is GOOD per the calendar", required: true, auto: false },
  { id: "sniper_pass", label: "Sniper score passes the configured threshold", required: true, auto: false },
  { id: "confidence_threshold", label: "AI decision confidence meets your minimum", required: true, auto: false },
  { id: "risk_score_ok", label: "AI decision risk score is below your maximum", required: true, auto: false },
  { id: "sl_tp_set", label: "Stop loss and take profit are explicitly defined", required: true, auto: false },
  { id: "live_disabled", label: "Account mode checked: this session is paper practice, not live execution", required: true, auto: false },
  // The coach never reads the account mode (an armed LIVE_SHARED trader is
  // not paper-only), so this auto item states only what the coach knows.
  { id: "paper_only", label: "This coaching session sends no orders (it only reviews; your account mode is on the dashboard's Trading Permission card)", required: true, auto: true },
];

const SAFE_DEFAULT_REVIEW_QUESTIONS = [
  "Did I follow the AI decision exactly, or override it?",
  "Did I obey every Risk Governor block and warning?",
  "Did I take any trade during degraded market data or wide spread?",
  "Did I overtrade beyond the daily session plan?",
  "Did I respect every active per-symbol cooldown?",
  "Did the setup actually match a playbook entry, or was it improvised?",
  "What single mistake repeated again today?",
  "What concrete lesson should the system learn from this session?",
  "What rule should be added or tightened in the playbook?",
];

export interface GenerateCoachOptions {
  // The trader being coached: every trade, decision, debrief, learning event,
  // autopilot run, snapshot and learning-memory row read is theirs.
  userId: number;
  reportType?: CoachReportType;
  persist?: boolean;
  log?: Logger;
  generatePlaybookEntries?: boolean;
}

export async function generateCoachReport(opts: GenerateCoachOptions): Promise<CoachReport> {
  const { userId } = opts;
  const reportType: CoachReportType = opts.reportType ?? "DAILY";
  const persist = opts.persist ?? false;
  const log = opts.log ?? NOOP_LOG;
  const coachReportId = `coach_${randomUUID()}`;

  log.info("Build II: coach generation started", { coachReportId, reportType });

  const dataSourcesRead: string[] = [];
  const missingDataSources: string[] = [];
  const warnings: string[] = [];

  // ── Build HH governor (read-only) ───────────────────────────────────────
  let governor: Awaited<ReturnType<typeof evaluateReadiness>> | null = null;
  try {
    governor = await evaluateReadiness({ persist: false, userId });
    dataSourcesRead.push("risk_governor_evaluations");
    log.info("Build II: governor status read", {
      governor_id: governor.governor_id,
      overallStatus: governor.overallStatus,
      paperTradingAllowed: governor.paperTradingAllowed,
    });
  } catch (e) {
    missingDataSources.push("risk_governor_evaluations");
    warnings.push("Risk Governor unavailable; coaching defaults to cautious WATCH_ONLY tone.");
    log.warn("Build II: governor unavailable", { err: String(e).slice(0, 200) });
  }

  // ── Performance data (paper trades + decisions + debriefs) ──────────────
  const thirtyAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  let trades: { id: number; symbol: string; status: string; pnl: number | null; decisionId: number | null; createdAt: Date }[] = [];
  let closed: typeof trades = [];
  let decisions: { id: number; symbol: string; action: string; confidence: number | null; riskScore: number | null }[] = [];
  let debriefs: { id: number; tradeId: number; result: string; biggestMistake: string | null }[] = [];
  let learnings: { id: number; symbol: string; result: string }[] = [];
  let edges: { id: number; symbol: string; signalName: string; action: string; sampleCount: number; winCount: number; lossCount: number; netPnl: number; avgPnl: number; edgeScore: number }[] = [];
  let mistakes: { id: number; tag: string; symbol: string; action: string; count: number; severityScore: number; recommendedGuardrail: string }[] = [];
  let cyclesRecent: { id: number; status: string; createdAt: Date }[] = [];

  try {
    const rows = await db.select().from(paperOrdersTable).where(eq(paperOrdersTable.userId, userId));
    trades = rows.map(r => ({ id: r.id, symbol: r.symbol, status: r.status, pnl: r.profitLoss ?? null, decisionId: r.decisionId ?? null, createdAt: r.createdAt }));
    // A finished trade only. A CANCELLED booking (it lost an idempotency race)
    // never traded, so it is neither a closed trade nor a 0-P&L sample.
    closed = trades.filter(t => t.status.startsWith("CLOSED"));
    dataSourcesRead.push("paper_orders");
  } catch { missingDataSources.push("paper_orders"); }

  try {
    const rows = await db.select().from(tradeDecisionLogsTable).where(and(eq(tradeDecisionLogsTable.userId, userId), gte(tradeDecisionLogsTable.createdAt, thirtyAgo)));
    decisions = rows.map(r => ({ id: r.id, symbol: r.symbol, action: r.action, confidence: r.confidence, riskScore: r.riskScore }));
    dataSourcesRead.push("trade_decision_logs");
  } catch { missingDataSources.push("trade_decision_logs"); }

  try {
    const rows = await db.select().from(postTradeDebriefsTable).where(and(eq(postTradeDebriefsTable.userId, userId), gte(postTradeDebriefsTable.createdAt, thirtyAgo)));
    debriefs = rows.map(r => ({ id: r.id, tradeId: r.tradeId, result: r.result, biggestMistake: r.biggestMistake ?? null }));
    dataSourcesRead.push("post_trade_debriefs");
  } catch { missingDataSources.push("post_trade_debriefs"); }

  try {
    const rows = await db.select().from(learningEventsTable).where(and(eq(learningEventsTable.userId, userId), gte(learningEventsTable.createdAt, thirtyAgo)));
    learnings = rows.map(r => ({ id: r.id, symbol: r.symbol, result: r.result }));
    dataSourcesRead.push("learning_events");
  } catch { missingDataSources.push("learning_events"); }

  try {
    // The trader's own learning memory only (item 8).
    edges = await listOwnEdges(userId);
    dataSourcesRead.push("strategy_edges");
  } catch { missingDataSources.push("strategy_edges"); }

  try {
    mistakes = await listOwnMistakes(userId);
    dataSourcesRead.push("mistake_patterns");
  } catch { missingDataSources.push("mistake_patterns"); }

  try {
    const rows = await db.select().from(autopilotCyclesTable).where(eq(autopilotCyclesTable.userId, userId)).orderBy(desc(autopilotCyclesTable.createdAt)).limit(50);
    cyclesRecent = rows.map(r => ({ id: r.id, status: r.status, createdAt: r.createdAt }));
    dataSourcesRead.push("autopilot_cycles");
  } catch { missingDataSources.push("autopilot_cycles"); }

  // ── Build GG performance snapshots (read-only) ──────────────────────────
  let dailySnaps: { date: string; netPnl: number; winRate: number; dayRating: string; dayStatus: string }[] = [];
  let symbolSnaps: { symbol: string; rangeKey: string; netPnl: number; winRate: number; edgeScore: number; learningConfidence: number }[] = [];
  let aiSnaps: { rangeKey: string; avgConfidence: number; avgRiskScore: number; avgEdgeScore: number }[] = [];
  try {
    const rows = await db.select().from(performanceDailySnapshotsTable).where(eq(performanceDailySnapshotsTable.userId, userId)).orderBy(desc(performanceDailySnapshotsTable.date)).limit(14);
    dailySnaps = rows.map(r => ({ date: r.date, netPnl: r.netPnl, winRate: r.winRate, dayRating: r.dayRating, dayStatus: r.dayStatus }));
    dataSourcesRead.push("performance_daily_snapshots");
  } catch { missingDataSources.push("performance_daily_snapshots"); }
  // Symbol and AI snapshots are computed live from the trader's own book: the
  // stored performance_symbol / ai_performance snapshot tables have no owner.
  try {
    const rows = await computeSymbolStats(userId, "30d");
    symbolSnaps = rows.map(r => ({ symbol: r.symbol, rangeKey: r.range_key, netPnl: r.net_pnl, winRate: r.win_rate, edgeScore: r.edge_score, learningConfidence: r.learning_confidence }));
    dataSourcesRead.push("performance_symbol_stats");
  } catch { missingDataSources.push("performance_symbol_stats"); }
  if (decisions.length > 0) {
    const avg = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
    aiSnaps = [{
      rangeKey: "30d",
      avgConfidence: avg(decisions.map(d => d.confidence ?? 0)),
      avgRiskScore: avg(decisions.map(d => d.riskScore ?? 0)),
      avgEdgeScore: 0,
    }];
  }

  log.info("Build II: data sources read", { dataSourcesRead, missingDataSources });
  log.info("Build II: performance data read", { dailySnaps: dailySnaps.length, symbolSnaps: symbolSnaps.length, aiSnaps: aiSnaps.length });
  log.info("Build II: mistake patterns read", { count: mistakes.length });

  // ── Compute performance metrics ─────────────────────────────────────────
  const wins = closed.filter(t => (t.pnl ?? 0) > 0).length;
  const losses = closed.filter(t => (t.pnl ?? 0) < 0).length;
  const netPnl = closed.reduce((s, t) => s + (t.pnl ?? 0), 0);
  const winRate = closed.length > 0 ? Number(((wins / closed.length) * 100).toFixed(2)) : 0;

  const bySymbolPnl = new Map<string, number>();
  for (const t of closed) bySymbolPnl.set(t.symbol, (bySymbolPnl.get(t.symbol) ?? 0) + (t.pnl ?? 0));
  const symbolEntries = [...bySymbolPnl.entries()];
  const bestSymbol = symbolEntries.length > 0 ? symbolEntries.reduce((a, b) => (a[1] >= b[1] ? a : b))[0] : null;
  const worstSymbol = symbolEntries.length > 0 ? symbolEntries.reduce((a, b) => (a[1] <= b[1] ? a : b))[0] : null;

  const edgesSorted = [...edges].sort((a, b) => b.edgeScore - a.edgeScore);
  const bestEdge = edgesSorted[0];
  const weakestEdge = edgesSorted[edgesSorted.length - 1];
  const bestSetup = bestEdge ? `${bestEdge.symbol}:${bestEdge.signalName}:${bestEdge.action}` : null;
  const weakestSetup = weakestEdge && weakestEdge !== bestEdge ? `${weakestEdge.symbol}:${weakestEdge.signalName}:${weakestEdge.action}` : null;

  // Correct linkage: paper_orders.decisionId -> trade_decision_logs.id.
  const closedDecisionIds = new Set(closed.map(t => t.decisionId).filter((x): x is number => typeof x === "number"));
  const tradedDecisions = decisions.filter(d => closedDecisionIds.has(d.id));
  // Decisions over decisions: a decision counts as won when at least one of its
  // closed trades won. (Counting winning TRADES over traded DECISIONS went
  // past 100% when one decision was traded more than once.)
  const wonDecisionIds = new Set(closed.filter(t => (t.pnl ?? 0) > 0 && t.decisionId != null).map(t => t.decisionId as number));
  const tradedDecisionWins = tradedDecisions.filter(d => wonDecisionIds.has(d.id)).length;
  const decisionToWinRate = tradedDecisions.length > 0
    ? Number(((tradedDecisionWins / tradedDecisions.length) * 100).toFixed(2))
    : 0;

  const learningConfidence = learnings.length >= 30 ? 80 : learnings.length >= 10 ? 50 : learnings.length >= 3 ? 25 : 10;

  // ── Repeated mistakes (top 5 by severity*count) ─────────────────────────
  const repeatedMistakesRanked = [...mistakes]
    .filter(m => m.count >= 2)
    .sort((a, b) => (b.severityScore * b.count) - (a.severityScore * a.count))
    .slice(0, 5)
    .map(m => ({
      tag: m.tag,
      count: m.count,
      severity: Number(m.severityScore.toFixed(1)),
      symbol: m.symbol || "ALL",
      recommendedGuardrail: m.recommendedGuardrail || `Pause and review every ${m.tag} occurrence before opening the next paper trade.`,
    }));

  // ── Top strengths / weaknesses ──────────────────────────────────────────
  const topStrengths: string[] = [];
  const topWeaknesses: string[] = [];

  if (bestEdge && bestEdge.sampleCount >= 5 && bestEdge.edgeScore > 5) {
    topStrengths.push(`${bestEdge.symbol} ${bestEdge.signalName} (${bestEdge.action}) — edge ${bestEdge.edgeScore.toFixed(1)} on ${bestEdge.sampleCount} trades.`);
  }
  if (winRate >= 55 && closed.length >= 10) topStrengths.push(`Paper win rate ${winRate}% on ${closed.length} closed trades.`);
  if (decisionToWinRate >= 55 && tradedDecisions.length >= 10) topStrengths.push(`AI decision-to-win rate ${decisionToWinRate}%.`);
  if (cyclesRecent.length > 0 && cyclesRecent.filter(c => c.status === "FAILED").length === 0) {
    topStrengths.push("Autopilot has no FAILED cycles in recent history.");
  }
  // GG-derived signals.
  const recentRatedDays = dailySnaps.filter(d => ["A", "B"].includes(d.dayRating));
  if (recentRatedDays.length >= 3) topStrengths.push(`${recentRatedDays.length} A/B-rated paper days in last ${dailySnaps.length}.`);
  const positiveSymbol30d = symbolSnaps.filter(s => s.rangeKey === "30d" && s.netPnl > 0 && s.learningConfidence >= 50).sort((a, b) => b.netPnl - a.netPnl)[0];
  if (positiveSymbol30d) topStrengths.push(`${positiveSymbol30d.symbol} (30d snapshot): net ${positiveSymbol30d.netPnl.toFixed(2)} with learning confidence ${positiveSymbol30d.learningConfidence.toFixed(0)}.`);
  const negativeSymbol30d = symbolSnaps.filter(s => s.rangeKey === "30d" && s.netPnl < 0).sort((a, b) => a.netPnl - b.netPnl)[0];
  if (negativeSymbol30d) topWeaknesses.push(`${negativeSymbol30d.symbol} (30d snapshot): net ${negativeSymbol30d.netPnl.toFixed(2)}, edge ${negativeSymbol30d.edgeScore.toFixed(1)}.`);
  const ai30 = aiSnaps.find(a => a.rangeKey === "30d");
  if (ai30 && ai30.avgRiskScore >= 60) topWeaknesses.push(`AI decisions over 30d run high-risk on average (avgRiskScore ${ai30.avgRiskScore.toFixed(1)}).`);

  if (weakestEdge && weakestEdge.sampleCount >= 5 && weakestEdge.edgeScore < -5) {
    topWeaknesses.push(`${weakestEdge.symbol} ${weakestEdge.signalName} (${weakestEdge.action}) — edge ${weakestEdge.edgeScore.toFixed(1)} on ${weakestEdge.sampleCount} trades.`);
  }
  if (closed.length >= 5 && winRate < 45) topWeaknesses.push(`Paper win rate ${winRate}% is below 45% over ${closed.length} closed trades.`);
  if (netPnl < 0 && closed.length >= 5) topWeaknesses.push(`Cumulative paper P&L is negative (${netPnl.toFixed(2)}).`);
  if (worstSymbol && (bySymbolPnl.get(worstSymbol) ?? 0) < 0) topWeaknesses.push(`${worstSymbol} is the weakest symbol with cumulative P&L ${(bySymbolPnl.get(worstSymbol) ?? 0).toFixed(2)}.`);

  // ── Active risk flags (from governor) ───────────────────────────────────
  const activeRiskFlags: CoachReport["activeRiskFlags"] = governor
    ? [
        ...governor.hardBlocks.map(b => ({ code: b.code, message: b.message, severity: b.severity })),
        ...governor.softWarnings.map(w => ({ code: w.code, message: w.message, severity: "WARN" })),
        ...governor.riskFlags.map(f => ({ code: f.code, message: f.message })),
      ]
    : [{ code: "GOVERNOR_UNAVAILABLE", message: "Risk Governor unavailable; defaulting to WATCH_ONLY guidance.", severity: "WARN" }];

  // ── Coaching tone driven by governor status ─────────────────────────────
  const govStatus = governor?.overallStatus ?? "UNKNOWN";
  const currentFocusAreas: string[] = [];
  const nextBestActions: string[] = [];

  if (govStatus === "LOCKED") {
    currentFocusAreas.push("System is LOCKED. Do not open any new paper trade. Investigate the live-trading flag immediately.");
    nextBestActions.push("Disable any live-trading flags and re-evaluate the Risk Governor before doing anything else.");
    nextBestActions.push("Switch to observe-only mode: read-only review of recent trades, debriefs, and learning events.");
  } else if (govStatus === "WATCH_ONLY") {
    currentFocusAreas.push("Watch-only mode: pause new paper trades and study what the system has already produced.");
    nextBestActions.push("Review today's debriefs and the most recent learning events before opening another paper trade.");
  } else if (govStatus === "PAPER_PAUSED") {
    currentFocusAreas.push("Paper trading is paused (cooldown or degraded data). Wait it out and rehearse the playbook.");
    nextBestActions.push("Wait out any active cooldowns and confirm market data quality is GOOD before resuming.");
  } else if (govStatus === "PAPER_CAUTION") {
    currentFocusAreas.push("Paper trading is allowed with caution. Stick to your strongest setups only.");
    nextBestActions.push("Trade only setups that already appear in the playbook with WATCHLIST or ACTIVE status.");
  } else if (govStatus === "PAPER_ALLOWED") {
    currentFocusAreas.push("Paper conditions are healthy. Continue executing the plan and capturing post-trade debriefs.");
    nextBestActions.push("Keep capturing a structured debrief for every closed paper trade — that feeds the learning engine.");
  } else {
    currentFocusAreas.push("Governor status is UNKNOWN. Default to a watch-only routine until status is confirmed.");
    nextBestActions.push("Re-run the Risk Governor evaluation and review the result before any new paper activity.");
  }

  if (repeatedMistakesRanked.length > 0) {
    currentFocusAreas.push(`Repeated mistake to fix: ${repeatedMistakesRanked[0].tag} (${repeatedMistakesRanked[0].count}× on ${repeatedMistakesRanked[0].symbol}).`);
    nextBestActions.push(`Add a hard rule: if you see ${repeatedMistakesRanked[0].tag} forming, STOP and run the post-session checklist before continuing.`);
  }

  if (learningConfidence < 30) {
    currentFocusAreas.push("Learning confidence is LOW — sample size is small. Treat all conclusions as provisional.");
    nextBestActions.push("Continue paper trading to grow the sample size before drawing strategy conclusions.");
  }

  if (weakestEdge && weakestEdge.sampleCount >= 5 && weakestEdge.edgeScore < -5) {
    nextBestActions.push(`Stop taking ${weakestEdge.symbol} ${weakestEdge.signalName} ${weakestEdge.action} setups until the edge recovers above 0.`);
  }

  // ── Always-on safety reminders ──────────────────────────────────────────
  warnings.push(LIVE_DISABLED_REMINDER);
  warnings.push(PAPER_MODE_REMINDER);
  if (learningConfidence < 30) warnings.push(`Learning confidence is ${learningConfidence}/100 — conclusions are provisional.`);
  if (governor && !governor.paperTradingAllowed) warnings.push(`Risk Governor currently blocks new paper trades (${govStatus}).`);

  // ── Pre-session checklist (governor-driven extras) ──────────────────────
  const preSessionChecklist = [...SAFE_DEFAULT_CHECKLIST];
  if (govStatus === "LOCKED") {
    preSessionChecklist.unshift({ id: "system_locked", label: "STOP — Risk Governor is LOCKED. Do NOT proceed.", required: true, auto: true });
  }

  // ── Playbook updates (optional; cheap by default) ───────────────────────
  let playbookUpdates: PlaybookUpdateSummary[] = [];
  if (opts.generatePlaybookEntries) {
    try {
      playbookUpdates = await generatePlaybook({ edges, mistakes, log });
      log.info("Build II: playbook updates created/updated", { count: playbookUpdates.length });
    } catch (e) {
      warnings.push("Playbook generation failed; existing entries are unchanged.");
      log.warn("Build II: playbook generation failed", { err: String(e).slice(0, 200) });
    }
  }

  // ── Coaching summary string ─────────────────────────────────────────────
  const coachingSummary = [
    `Coach report (${reportType}) — Risk Governor status: ${govStatus}.`,
    governor ? `Readiness ${governor.readinessScore}/${governor.readinessGrade} (${governor.readinessLevel}).` : "Readiness unavailable.",
    closed.length > 0 ? `Recent paper performance: ${wins}W/${losses}L on ${closed.length} closed trades, win rate ${winRate}%, net P&L ${netPnl.toFixed(2)}.` : "No closed paper trades yet — focus on building a sample.",
    repeatedMistakesRanked.length > 0 ? `Top repeated mistake: ${repeatedMistakesRanked[0].tag} (${repeatedMistakesRanked[0].count}×).` : "No high-frequency mistake patterns detected.",
    LIVE_DISABLED_REMINDER,
  ].join(" ");

  log.info("Build II: warnings generated", { count: warnings.length });

  const report: CoachReport = {
    coach_report_id: coachReportId,
    generated_at: new Date().toISOString(),
    mode: "PAPER_ONLY",
    liveTradingStatus: "DISABLED",
    reportType,
    traderStatus: {
      readinessEvaluated: governor != null,
      readinessUnavailableReason: governor ? null : "Readiness could not be evaluated: the Risk Governor did not respond for this report.",
      readinessScore: governor?.readinessScore ?? null,
      readinessGrade: governor?.readinessGrade ?? null,
      readinessLevel: governor?.readinessLevel ?? null,
      governorStatus: govStatus,
      paperTradingAllowed: governor?.paperTradingAllowed ?? null,
      autopilotAllowed: governor?.autopilotAllowed ?? null,
      liveTradingAllowed: false,
    },
    performanceSummary: {
      totalTrades: trades.length,
      closedTrades: closed.length,
      winRate,
      netPnl: Number(netPnl.toFixed(2)),
      bestSymbol,
      worstSymbol,
      bestSetup,
      weakestSetup,
      decisionToWinRate,
      learningConfidence,
    },
    topStrengths,
    topWeaknesses,
    repeatedMistakes: repeatedMistakesRanked,
    activeRiskFlags,
    currentFocusAreas,
    nextBestActions,
    preSessionChecklist,
    postSessionReviewQuestions: SAFE_DEFAULT_REVIEW_QUESTIONS,
    playbookUpdates,
    warnings,
    coachingSummary,
    generatedBy: "SYSTEM_TRADER_COACH",
    dataSourcesRead,
    missingDataSources,
  };

  // ── Persist (optional) ──────────────────────────────────────────────────
  if (persist) {
    try {
      await db.insert(traderCoachReportsTable).values({
        userId,
        coachReportId,
        reportType,
        // The columns are NOT NULL (no migration here). An unevaluated
        // report is stored with level "UNAVAILABLE" / grade "N/A" so the row
        // never reads as a measured NOT_READY / F verdict; the score column
        // must hold a number and is 0 only alongside that marker.
        readinessScore: report.traderStatus.readinessScore ?? 0,
        readinessGrade: report.traderStatus.readinessGrade ?? "N/A",
        readinessLevel: report.traderStatus.readinessLevel ?? "UNAVAILABLE",
        governorStatus: govStatus,
        performanceSummary: report.performanceSummary as unknown as Record<string, unknown>,
        topStrengths,
        topWeaknesses,
        repeatedMistakes: repeatedMistakesRanked as unknown as Record<string, unknown>[],
        activeRiskFlags: activeRiskFlags as unknown as Record<string, unknown>[],
        currentFocusAreas,
        nextBestActions,
        preSessionChecklist: preSessionChecklist as unknown as Record<string, unknown>[],
        postSessionReviewQuestions: SAFE_DEFAULT_REVIEW_QUESTIONS,
        playbookUpdates: playbookUpdates as unknown as Record<string, unknown>[],
        warnings,
        coachingSummary,
      });
      await db.insert(traderCoachLogsTable).values({
        coachReportId, eventType: "COACH_REPORT_STORED", severity: "INFO",
        message: `Coach report ${coachReportId} stored (${reportType}, governor=${govStatus}).`,
        details: { dataSourcesRead, missingDataSources, playbookUpdates: playbookUpdates.length } as unknown as Record<string, unknown>,
      });
      log.info("Build II: report stored", { coachReportId });
    } catch (e) {
      warnings.push("Coach report could not be persisted; returned in-memory only.");
      log.warn("Build II: persist failed", { err: String(e).slice(0, 200) });
    }
  }

  log.info("Build II: coach generation completed", { coachReportId, reportType, governorStatus: govStatus });
  return report;
}
