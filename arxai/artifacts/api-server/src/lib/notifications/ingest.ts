// Build LL — Ingest scanner.
//
// Pulls recent rows from existing AA..KK event/log tables and feeds them
// through the rule engine via notify(). Idempotent: every call passes
// `idempotent: true` AND a stable `sourceEventId` per source row, so re-running
// ingest on unchanged data produces SKIPPED results (no repeat_count inflation).
//
// SAFETY: read-only against source tables; writes only to LL tables.

import {
  db,
  riskGovernorEvaluationsTable,
  paperOrdersTable,
  autopilotCyclesTable,
  dataImportsTable,
  postTradeDebriefsTable,
  learningEventsTable,
  tradeDecisionLogsTable,
} from "@workspace/db";
import { listOwnMistakes } from "../learning/scopedMemory.js";
import { listOwnerReadOnlyLogs, listOwnerReadOnlySnapshots } from "../brokerHub/readOnlySnapshots.js";
import { desc, eq } from "drizzle-orm";
import { notify, type NotifyResult } from "./service.js";
import { governorOwner } from "../readiness/governorScope.js";
import {
  ruleGovernorEvaluation, rulePaperExecution, ruleAutopilot,
  ruleDebrief, ruleLearning, ruleImport, ruleBroker, ruleAADecision,
  type NotifyInput,
} from "./rules.js";

interface IngestStats { source: string; scanned: number; created: number; updated: number; skipped: number; }

function tally(stats: IngestStats, r: NotifyResult) {
  stats.scanned++;
  if (r.status === "CREATED") stats.created++;
  else if (r.status === "UPDATED") stats.updated++;
  else stats.skipped++;
}

function ts(d: Date | null | undefined): string {
  return d ? String((d as Date).getTime()) : "0";
}

// Ingest runs for one user: it reads that user's own source rows and files the
// resulting notifications under them, mistake patterns included (learning
// memory is per trader).
async function fireAs(
  s: IngestStats,
  inp: NotifyInput | null,
  sourceEventId: string,
  userId: number | null,
) {
  if (!inp) return;
  inp.sourceEventId = sourceEventId;
  tally(s, await notify({ ...inp, userId }, { idempotent: true }));
}

export async function ingest(opts: { limitPerSource?: number; userId: number }) {
  const lim = opts.limitPerSource ?? 50;
  const uid = opts.userId;
  const fire = (s: IngestStats, inp: NotifyInput | null, sourceEventId: string, userId: number | null = uid) =>
    fireAs(s, inp, sourceEventId, userId);
  const stats: IngestStats[] = [];

  // HH governor evaluations
  {
    const s: IngestStats = { source: "HH:risk_governor_evaluations", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(riskGovernorEvaluationsTable).orderBy(desc(riskGovernorEvaluationsTable.createdAt)).limit(lim);
    for (const r of rows) {
      // A trader's evaluation is filed under that trader only; another
      // trader's is skipped. Untagged (install-wide/legacy) rows stay
      // system-wide.
      const owner = governorOwner(r.governorId);
      if (owner != null && owner !== uid) { s.scanned++; s.skipped++; continue; }
      const inp = ruleGovernorEvaluation({
        governorId: r.governorId,
        overallStatus: r.overallStatus,
        liveTradingAllowed: r.liveTradingAllowed ?? false,
        hardBlocks: (r.hardBlocks as Array<{ code: string; severity: string; message: string }>) ?? [],
        metrics: (r.metrics as { dailyPnl?: number; dailyLossLimit?: number }) ?? {},
      });
      await fire(s, inp, `HH:eval:${r.governorId}:${ts(r.createdAt)}`, owner == null ? null : uid);
    }
    stats.push(s);
  }

  // EE paper orders
  {
    const s: IngestStats = { source: "EE:paper_orders", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(paperOrdersTable).where(eq(paperOrdersTable.userId, uid)).orderBy(desc(paperOrdersTable.createdAt)).limit(lim);
    for (const r of rows) {
      await fire(s,
        rulePaperExecution({ paperOrderId: r.id, event: "OPENED", symbol: r.symbol ?? undefined }),
        `EE:open:${r.id}:${ts(r.createdAt)}`);
      const status = (r.status ?? "").toString().toUpperCase();
      const pnl = r.profitLoss ?? null;
      if (r.closedAt && (status === "CLOSED" || status === "TP_HIT" || status === "SL_HIT" || status === "MANUAL_CLOSED")) {
        const evt = status === "TP_HIT" ? "TP_HIT" : status === "SL_HIT" ? "SL_HIT" : "MANUAL_CLOSE";
        await fire(s,
          rulePaperExecution({ paperOrderId: r.id, event: evt as "TP_HIT"|"SL_HIT"|"MANUAL_CLOSE", symbol: r.symbol ?? undefined, pnl }),
          `EE:close:${r.id}:${ts(r.closedAt)}`);
      }
    }
    stats.push(s);
  }

  // FF autopilot cycles
  {
    const s: IngestStats = { source: "FF:autopilot_cycles", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(autopilotCyclesTable).where(eq(autopilotCyclesTable.userId, uid)).orderBy(desc(autopilotCyclesTable.createdAt)).limit(lim);
    for (const r of rows) {
      const cycleId = r.autopilotCycleId;
      const status = (r.status ?? "").toString().toUpperCase();
      if (status === "STARTED" || status === "RUNNING")
        await fire(s, ruleAutopilot({ cycleId, event: "STARTED" }), `FF:start:${cycleId}:${ts(r.createdAt)}`);
      if (status === "FINISHED" || status === "STOPPED")
        await fire(s, ruleAutopilot({ cycleId, event: "STOPPED" }), `FF:stop:${cycleId}:${ts(r.createdAt)}`);
      const errs = (r.errors as unknown[]) ?? [];
      if (errs.length)
        await fire(s, ruleAutopilot({ cycleId, event: "PAUSED_BY_GOVERNOR", reason: String(errs[0]).slice(0, 80) }),
          `FF:pause:${cycleId}:${ts(r.createdAt)}`);
    }
    stats.push(s);
  }

  // BB debriefs
  {
    const s: IngestStats = { source: "BB:post_trade_debriefs", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(postTradeDebriefsTable).where(eq(postTradeDebriefsTable.userId, uid)).orderBy(desc(postTradeDebriefsTable.createdAt)).limit(lim);
    for (const r of rows) {
      await fire(s, ruleDebrief({ debriefId: r.id, event: "CREATED", tradeId: r.tradeId ?? undefined }),
        `BB:created:${r.id}:${ts(r.createdAt)}`);
    }
    stats.push(s);
  }

  // CC learning events
  {
    const s: IngestStats = { source: "CC:learning_events", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(learningEventsTable).where(eq(learningEventsTable.userId, uid)).orderBy(desc(learningEventsTable.createdAt)).limit(lim);
    for (const r of rows) {
      await fire(s, ruleLearning({ learningEventId: r.id, event: "PROCESSED", symbol: r.symbol ?? undefined }),
        `CC:processed:${r.id}:${ts(r.createdAt)}`);
    }
    stats.push(s);
  }

  // CC mistake patterns rising
  {
    const s: IngestStats = { source: "CC:mistake_patterns", scanned: 0, created: 0, updated: 0, skipped: 0 };
    // Only this trader's own patterns: another trader's mistakes are not theirs to see.
    const rows = await listOwnMistakes(uid, { limit: lim });
    for (const r of rows) {
      if ((r.count ?? 0) >= 3) {
        await fire(s,
          ruleLearning({ learningEventId: r.id, event: "REPEATED_MISTAKE_RISING",
            tag: r.tag ?? undefined, count: r.count ?? undefined, symbol: r.symbol ?? undefined }),
          `CC:rising:${r.id}:${r.count ?? 0}:${ts(r.updatedAt)}`);
      }
    }
    stats.push(s);
  }

  // KK data imports
  {
    const s: IngestStats = { source: "KK:data_imports", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(dataImportsTable).orderBy(desc(dataImportsTable.createdAt)).limit(lim);
    for (const r of rows) {
      const inp = ruleImport({
        importId: r.importId, status: r.status,
        warnings: (r.warnings as string[]) ?? [], errors: (r.errors as string[]) ?? [],
      });
      // data_imports has no owner column — system-wide.
      await fire(s, inp, `KK:import:${r.importId}:${r.status}:${ts(r.createdAt)}`, null);
    }
    stats.push(s);
  }

  // KK broker logs (unsafe mode)
  {
    const s: IngestStats = { source: "KK:broker_readonly_logs", scanned: 0, created: 0, updated: 0, skipped: 0 };
    // Broker diagnostics are private per-user data. A missing owner scopes to
    // no real user (0), so background/legacy callers fail closed.
    const brokerOwnerId = opts.userId ?? 0;
    const rows = await listOwnerReadOnlyLogs(brokerOwnerId, lim, "createdAt");
    for (const r of rows) {
      if (r.eventType === "BROKER_MODE_UNSAFE" || (r.severity === "CRITICAL" && /BROKER_MODE/i.test(r.message))) {
        const det = (r.details as Record<string, unknown>) ?? {};
        const inp = ruleBroker({ event: "UNSAFE_MODE_REJECTED", brokerModeEnv: String(det.brokerModeEnv ?? det.env ?? "unknown") });
        if (inp) {
          inp.sourceEventId = `KK:brokerlog:${r.id}:${ts(r.createdAt)}`;
          inp.dedupeKey = `${inp.dedupeKey}:USER:${brokerOwnerId}`;
          tally(s, await notify({ ...inp, userId: brokerOwnerId }, { idempotent: true }));
        }
      }
    }
    stats.push(s);
  }

  // KK broker snapshots (info)
  {
    const s: IngestStats = { source: "KK:broker_readonly_snapshots", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const brokerOwnerId = opts.userId ?? 0;
    const rows = await listOwnerReadOnlySnapshots(brokerOwnerId, lim, "createdAt");
    for (const r of rows) {
      const inp = ruleBroker({ event: "SNAPSHOT_CREATED", snapshotId: r.snapshotId });
      if (inp) {
        inp.sourceEventId = `KK:snapshot:${r.snapshotId}:${ts(r.createdAt)}`;
        inp.dedupeKey = `${inp.dedupeKey}:USER:${brokerOwnerId}`;
        tally(s, await notify({ ...inp, userId: brokerOwnerId }, { idempotent: true }));
      }
    }
    stats.push(s);
  }

  // AA decisions
  {
    const s: IngestStats = { source: "AA:trade_decision_logs", scanned: 0, created: 0, updated: 0, skipped: 0 };
    const rows = await db.select().from(tradeDecisionLogsTable).where(eq(tradeDecisionLogsTable.userId, uid)).orderBy(desc(tradeDecisionLogsTable.createdAt)).limit(lim);
    for (const r of rows) {
      const inp = ruleAADecision({
        decisionId: r.id, symbol: r.symbol ?? undefined,
        shouldTrade: r.shouldTrade ?? false,
        // Both columns default to "" (never null): an empty invalidation
        // reason must fall through to the trade-window reason.
        reason: r.invalidationReason || r.tradeWindowReason || undefined,
        riskScore: r.riskScore ?? undefined,
      });
      await fire(s, inp, `AA:decision:${r.id}:${ts(r.createdAt)}`);
    }
    stats.push(s);
  }

  return { stats, totals: stats.reduce((a, b) => ({
    scanned: a.scanned + b.scanned, created: a.created + b.created,
    updated: a.updated + b.updated, skipped: a.skipped + b.skipped,
  }), { scanned: 0, created: 0, updated: 0, skipped: 0 }) };
}
