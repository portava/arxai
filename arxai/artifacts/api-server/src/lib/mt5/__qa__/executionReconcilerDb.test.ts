// EA execution-result reconciler against Postgres: mt5_commands lifecycle,
// the linked trade action, the demo position book, shared-master
// attribution, unattributed master fills, partial-fill evidence and the
// trade-command audit log.
//
// execution_events is append-only: the PARTIAL_FILL row this file writes stays.
//
// Run: pnpm run test:execution-reconciler-db

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  db, usersTable, mt5CommandsTable, tradeActionRequestsTable, livePositionsTable,
  sharedTradeAttributionTable, sharedMasterAccountsTable, unattributedMasterTradesTable,
  tradeCommandAuditLogTable, tradeDecisionTimelineTable, notificationsTable, arxLiveCommandsTable,
} from "@workspace/db";
import { reconcileExecutionResult, recordDemoPositionGone, brokerRejectionHint } from "../executionReconciler.js";

const TAG = `qa-exr-${process.pid}-${Date.now()}`;
const EMAILS = [`${TAG}-a@example.test`, `${TAG}-b@example.test`];
let U = 0; let OTHER = 0; let seq = 0;
const MASTER_CONN = 900_000_000 + (process.pid % 100_000);

async function userIds() {
  return (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((r) => r.id);
}
async function cleanup() {
  const ids = await userIds();
  await db.delete(sharedMasterAccountsTable).where(eq(sharedMasterAccountsTable.connectionId, MASTER_CONN));
  await db.delete(unattributedMasterTradesTable).where(eq(unattributedMasterTradesTable.masterConnectionId, MASTER_CONN));
  if (!ids.length) return;
  await db.delete(sharedTradeAttributionTable).where(inArray(sharedTradeAttributionTable.userId, ids));
  await db.delete(tradeCommandAuditLogTable).where(inArray(tradeCommandAuditLogTable.userId, ids));
  await db.delete(tradeDecisionTimelineTable).where(inArray(tradeDecisionTimelineTable.userId, ids));
  await db.delete(notificationsTable).where(inArray(notificationsTable.userId, ids));
  await db.delete(tradeActionRequestsTable).where(inArray(tradeActionRequestsTable.userId, ids));
  await db.delete(livePositionsTable).where(inArray(livePositionsTable.userId, ids));
  await db.delete(mt5CommandsTable).where(inArray(mt5CommandsTable.userId, ids));
  // execution_events is append-only (vault guard): evidence rows stay.
  await db.delete(arxLiveCommandsTable).where(inArray(arxLiveCommandsTable.userId, ids));
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
}
before(async () => {
  await cleanup();
  const rows = await db.insert(usersTable)
    .values(EMAILS.map((email) => ({ email, name: email, role: "USER", isSystemUser: true })))
    .returning({ id: usersTable.id });
  [U, OTHER] = rows.map((r) => r.id) as [number, number];
});
after(cleanup);

type Cmd = typeof mt5CommandsTable.$inferSelect;
async function command(o: Partial<typeof mt5CommandsTable.$inferInsert> = {}): Promise<Cmd> {
  const [c] = await db.insert(mt5CommandsTable).values({
    userId: U, action: "OPEN", symbol: "EURUSD", side: "BUY", lot: 0.1, status: "sent", ...o,
  } as typeof mt5CommandsTable.$inferInsert).returning();
  return c!;
}
async function action(cmd: Cmd, o: Partial<typeof tradeActionRequestsTable.$inferInsert> = {}) {
  const [a] = await db.insert(tradeActionRequestsTable).values({
    userId: cmd.userId!, tradeKey: `${TAG}-k${++seq}`, tradeCommandId: cmd.id, actionType: "OPEN_TRADE",
    requestedMode: "DEMO", symbol: cmd.symbol ?? "EURUSD", side: cmd.side ?? "BUY", lotSize: cmd.lot ?? 0.1,
    status: "sent_to_mt5", ...o,
  } as typeof tradeActionRequestsTable.$inferInsert).returning();
  return a!;
}
const fresh = async (id: number) => (await db.select().from(mt5CommandsTable).where(eq(mt5CommandsTable.id, id)))[0]!;
const freshAction = async (id: number) => (await db.select().from(tradeActionRequestsTable).where(eq(tradeActionRequestsTable.id, id)))[0]!;
async function demoPosition(o: Partial<typeof livePositionsTable.$inferInsert>) {
  const [p] = await db.insert(livePositionsTable).values({
    userId: U, brokerPositionId: `P${++seq}`, symbol: "EURUSD", direction: "BUY", lotSize: 0.1,
    entryPrice: 1.1, status: "OPEN", openedAt: new Date(), ...o,
  } as typeof livePositionsTable.$inferInsert).returning();
  return p!;
}
const pos = async (id: number) => (await db.select().from(livePositionsTable).where(eq(livePositionsTable.id, id)))[0]!;

test("a result for a terminal command is a no-op duplicate", async () => {
  const c = await command({ status: "completed", fillPrice: 1.1 });
  const r = await reconcileExecutionResult({ command: c, result: { commandId: c.id, status: "failed", errorMessage: "late" } });
  assert.deepEqual([r.reconciled, r.duplicate, r.reason], [false, true, "command_already_terminal"]);
  const f = await fresh(c.id);
  assert.equal(f.status, "completed");
  assert.equal(f.errorMessage, null);
});

test("OPEN executed: command completed, action executed with timeline + notification, demo position opened", async () => {
  const c = await command();
  const a = await action(c);
  const r = await reconcileExecutionResult({ command: c, result: {
    commandId: c.id, status: "executed", mt5OrderTicket: "5001", mt5PositionTicket: "6001",
    lotSizeFilled: 0.1, fillPrice: 1.1005, slippage: 0.2, stopLoss: 1.09, takeProfit: 1.12, brokerMessage: "done",
  } });
  assert.equal(r.reconciled, true);
  assert.equal(r.commandStatus, "completed");
  assert.equal(r.actionStatus, "executed");
  const f = await fresh(c.id);
  assert.equal(f.status, "completed");
  assert.ok(f.completedAt);
  assert.equal(f.failedAt, null);
  assert.equal(f.ticket, 6001);
  assert.equal(f.mt5PositionTicket, "6001");
  assert.equal(f.filledLotSize, 0.1);
  const fa = await freshAction(a.id);
  assert.equal(fa.status, "executed");
  assert.equal(fa.mt5Ticket, "6001");
  assert.equal(fa.fillPrice, 1.1005);
  assert.ok(fa.executedAt);
  const tl = await db.select().from(tradeDecisionTimelineTable).where(eq(tradeDecisionTimelineTable.userId, U));
  assert.ok(tl.some((t) => (t as Record<string, unknown>)["eventType"] === "action_executed"));
  const n = await db.select().from(notificationsTable).where(eq(notificationsTable.userId, U));
  assert.ok(n.length >= 1, "the trader is notified");
  assert.ok(r.livePositionId);
  const p = await pos(r.livePositionId!);
  assert.deepEqual([p.status, p.brokerPositionId, p.direction, p.stopLoss], ["OPEN", "6001", "BUY", 1.09]);
  assert.ok(Math.abs(p.entryPrice - 1.1005) < 1e-6);

  // A second OPEN fill on the same ticket updates the same row, never a duplicate.
  const c2 = await command();
  const r2 = await reconcileExecutionResult({ command: c2, result: { commandId: c2.id, status: "executed", mt5PositionTicket: "6001", lotSizeFilled: 0.2, fillPrice: 1.101 } });
  assert.equal(r2.livePositionId, r.livePositionId);
  assert.ok(Math.abs((await pos(r.livePositionId!)).lotSize - 0.2) < 1e-6);
});

test("rejected: command failed with the broker reason; action rejected; attribution marked rejected", async () => {
  const c = await command();
  const a = await action(c);
  const [att] = await db.insert(sharedTradeAttributionTable).values({
    userId: U, virtualAccountId: 1, sharedMasterAccountId: 1, masterConnectionId: MASTER_CONN,
    tradeCommandId: c.id, symbol: "EURUSD", side: "BUY", lotSize: 0.1, status: "pending",
  } as typeof sharedTradeAttributionTable.$inferInsert).returning();
  const r = await reconcileExecutionResult({ command: c, result: {
    commandId: c.id, status: "rejected", errorCode: "TRADE_RETCODE_NO_MONEY", brokerMessage: "not enough money",
  } });
  assert.equal(r.commandStatus, "failed");
  const f = await fresh(c.id);
  assert.equal(f.status, "failed");
  assert.ok(f.failedAt);
  assert.equal(f.completedAt, null);
  assert.equal(f.errorMessage, "not enough money");
  const fa = await freshAction(a.id);
  assert.equal(fa.status, "rejected");
  assert.equal(fa.rejectionReason, "not enough money");
  assert.equal(fa.executedAt, null);
  const [fatt] = await db.select().from(sharedTradeAttributionTable).where(eq(sharedTradeAttributionTable.id, att!.id));
  assert.equal(fatt!.status, "rejected");
  assert.equal(fatt!.rejectionReason, "not enough money");
});

test("pending keeps both rows in flight", async () => {
  const c = await command({ status: "delivered" });
  const a = await action(c, { status: "approved" });
  const r = await reconcileExecutionResult({ command: c, result: { commandId: c.id, status: "pending" } });
  assert.equal(r.commandStatus, "sent");
  assert.equal((await fresh(c.id)).completedAt, null);
  assert.equal((await freshAction(a.id)).status, "sent_to_mt5");
});

test("a partial OPEN fill stays non-terminal and appends PARTIAL_FILL evidence to its bridged live command", async () => {
  const [live] = await db.insert(arxLiveCommandsTable).values({
    commandId: `${TAG}-live-1`, userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", symbol: "EURUSD", side: "BUY",
    orderType: "MARKET_BUY", requestedVolume: 0.1, status: "SENT_TO_MT5_LIVE",
  } as typeof arxLiveCommandsTable.$inferInsert).returning();
  const c = await command({ payload: { bridged: "LIVE_PHASE_B", liveCommandId: live!.commandId } });
  const a = await action(c);
  const r = await reconcileExecutionResult({ command: c, result: {
    commandId: c.id, status: "partial", mt5PositionTicket: "6101", lotSizeRequested: 0.1, lotSizeFilled: 0.04, fillPrice: 1.1,
  } });
  assert.equal(r.commandStatus, "partial");
  const f = await fresh(c.id);
  assert.equal(f.status, "partial");
  assert.equal(f.completedAt, null, "a partial is never stamped complete");
  assert.equal((await freshAction(a.id)).status, "partially_filled");
  const ev = await db.execute(sql`select payload from execution_events where command_id = ${live!.id} and event_type = 'PARTIAL_FILL'`);
  const p = (ev as unknown as { rows: Array<{ payload: Record<string, unknown> }> }).rows[0]?.payload;
  assert.ok(p, "PARTIAL_FILL evidence appended");
  assert.equal(p["executedVolume"], 0.04);
  assert.equal(p["remainingVolume"], 0.06);
  assert.equal(p["brokerTicket"], "6101");

  // A later full fill terminalises the partial (monotonic, not frozen).
  const r2 = await reconcileExecutionResult({ command: await fresh(c.id), result: { commandId: c.id, status: "executed", lotSizeFilled: 0.1 } });
  assert.equal(r2.commandStatus, "completed");
});

test("an already-terminal action is only enriched: nulls filled, status and existing values kept", async () => {
  const c = await command();
  const a = await action(c, { status: "executed", fillPrice: 1.2, mt5Ticket: null });
  const r = await reconcileExecutionResult({ command: c, result: { commandId: c.id, status: "rejected", fillPrice: 1.3, mt5PositionTicket: "6201", brokerMessage: "late" } });
  assert.equal(r.reason, "action_already_terminal_enriched");
  assert.equal(r.duplicate, true);
  const fa = await freshAction(a.id);
  assert.equal(fa.status, "executed");
  assert.equal(fa.fillPrice, 1.2, "an existing value is never overwritten");
  assert.equal(fa.mt5Ticket, "6201", "a missing value is filled in");
});

test("CLOSE: a partial close shrinks the position, a full close closes it; another trader's same ticket is untouched", async () => {
  const mine = await demoPosition({ brokerPositionId: "7001", lotSize: 0.3 });
  const theirs = await demoPosition({ userId: OTHER, brokerPositionId: "7001", lotSize: 0.3 });
  const c1 = await command({ action: "CLOSE", lot: 0.1 });
  await reconcileExecutionResult({ command: c1, result: { commandId: c1.id, status: "executed", mt5PositionTicket: "7001", lotSizeFilled: 0.1, fillPrice: 1.105 } });
  const p1 = await pos(mine.id);
  assert.equal(p1.status, "OPEN");
  assert.ok(Math.abs(p1.lotSize - 0.2) < 1e-6);
  const c2 = await command({ action: "CLOSE", lot: 0.2 });
  await reconcileExecutionResult({ command: c2, result: { commandId: c2.id, status: "executed", mt5PositionTicket: "7001", lotSizeFilled: 0.2, fillPrice: 1.106 } });
  const p2 = await pos(mine.id);
  assert.equal(p2.status, "CLOSED");
  assert.ok(p2.closedAt);
  const t = await pos(theirs.id);
  assert.equal(t.status, "OPEN");
  assert.ok(Math.abs(t.lotSize - 0.3) < 1e-6);
});

test("MODIFY moves the stop and target on the trader's own row only", async () => {
  const mine = await demoPosition({ brokerPositionId: "7101", stopLoss: 1.0 });
  const theirs = await demoPosition({ userId: OTHER, brokerPositionId: "7101", stopLoss: 1.0 });
  const c = await command({ action: "MODIFY" });
  await reconcileExecutionResult({ command: c, result: { commandId: c.id, status: "executed", mt5PositionTicket: "7101", stopLoss: 1.08, takeProfit: 1.15 } });
  const p = await pos(mine.id);
  assert.ok(Math.abs((p.stopLoss ?? 0) - 1.08) < 1e-6);
  assert.ok(Math.abs((p.takeProfit ?? 0) - 1.15) < 1e-6);
  assert.ok(Math.abs(((await pos(theirs.id)).stopLoss ?? 0) - 1.0) < 1e-6);
});

test("shared-master attribution follows the fill: open on OPEN, closed with the exit price on CLOSE", async () => {
  const open = await command({ mt5ConnectionId: MASTER_CONN });
  const [att] = await db.insert(sharedTradeAttributionTable).values({
    userId: U, virtualAccountId: 1, sharedMasterAccountId: 1, masterConnectionId: MASTER_CONN,
    tradeCommandId: open.id, symbol: "EURUSD", side: "BUY", lotSize: 0.1, status: "pending",
  } as typeof sharedTradeAttributionTable.$inferInsert).returning();
  const r = await reconcileExecutionResult({ command: open, result: { commandId: open.id, status: "executed", mt5OrderTicket: "8001", mt5PositionTicket: "8002", fillPrice: 1.1 } });
  assert.equal(r.attributionId, att!.id);
  let [a] = await db.select().from(sharedTradeAttributionTable).where(eq(sharedTradeAttributionTable.id, att!.id));
  assert.deepEqual([a!.status, a!.entryPrice, a!.mt5PositionTicket], ["open", 1.1, "8002"]);
  assert.ok(a!.openedAt);

  const close = await command({ action: "CLOSE", mt5ConnectionId: MASTER_CONN });
  await db.update(sharedTradeAttributionTable).set({ tradeCommandId: close.id }).where(eq(sharedTradeAttributionTable.id, att!.id));
  await reconcileExecutionResult({ command: close, result: { commandId: close.id, status: "executed", mt5PositionTicket: "8002", fillPrice: 1.11 } });
  [a] = await db.select().from(sharedTradeAttributionTable).where(eq(sharedTradeAttributionTable.id, att!.id));
  assert.deepEqual([a!.status, a!.closePrice, a!.entryPrice], ["closed", 1.11, 1.1]);
  assert.ok(a!.closedAt);
});

test("a fill on a registered master with no attribution is recorded for admin review", async () => {
  await db.insert(sharedMasterAccountsTable).values({ connectionId: MASTER_CONN, accountType: "demo" } as typeof sharedMasterAccountsTable.$inferInsert);
  const c = await command({ mt5ConnectionId: MASTER_CONN, side: "sell" });
  await reconcileExecutionResult({ command: c, result: { commandId: c.id, status: "executed", mt5PositionTicket: "8101", fillPrice: 1.2, lotSizeFilled: 0.1 } });
  const [u] = await db.select().from(unattributedMasterTradesTable).where(and(
    eq(unattributedMasterTradesTable.masterConnectionId, MASTER_CONN),
    eq(unattributedMasterTradesTable.mt5PositionTicket, "8101"),
  ));
  assert.ok(u, "orphan fill recorded");
  assert.equal(u!.side, "SELL");
  assert.equal(u!.symbol, "EURUSD");

  // Not a registered master: a missing attribution is benign (user-owned mode).
  const own = await command({ mt5ConnectionId: MASTER_CONN + 1 });
  await reconcileExecutionResult({ command: own, result: { commandId: own.id, status: "executed", mt5PositionTicket: "8102", fillPrice: 1.2 } });
  const none = await db.select().from(unattributedMasterTradesTable).where(eq(unattributedMasterTradesTable.mt5PositionTicket, "8102"));
  assert.equal(none.length, 0);
});

test("the trade-command audit log: only the row tied to this command changes, never earlier history", async () => {
  const audit = async (status: string, guardSnapshot: Record<string, unknown> = {}) => (await db.insert(tradeCommandAuditLogTable).values({
    userId: U, mode: "DEMO", symbol: "GBPUSD", side: "BUY", lotSize: 0.1, status, requestedBy: "user", guardSnapshot,
  } as typeof tradeCommandAuditLogTable.$inferInsert).returning())[0]!;
  const refused = await audit("REJECTED");
  const earlier = await audit("EXECUTED");
  const c = await command({ symbol: "GBPUSD" });
  const linked = await audit("APPROVED", { placement: { status: "QUEUED", commandId: c.id } });
  await reconcileExecutionResult({ command: c, result: { commandId: c.id, status: "failed", brokerMessage: "off quotes" } });
  const st = async (id: number) => (await db.select().from(tradeCommandAuditLogTable).where(eq(tradeCommandAuditLogTable.id, id)))[0]!;
  assert.equal((await st(refused.id)).status, "REJECTED", "a guard refusal is never rewritten");
  assert.equal((await st(earlier.id)).status, "EXECUTED", "an earlier fill is never rewritten FAILED");
  const l = await st(linked.id);
  assert.equal(l.status, "FAILED");
  assert.equal(l.rejectionReason, "off quotes");
});

test("recordDemoPositionGone closes only the trader's own open row", async () => {
  const mine = await demoPosition({ unrealizedProfitLoss: 5 });
  const now = new Date();
  await recordDemoPositionGone(OTHER, mine.id, now);
  assert.equal((await pos(mine.id)).status, "OPEN", "another trader cannot close it");
  await recordDemoPositionGone(U, mine.id, now);
  const p = await pos(mine.id);
  assert.equal(p.status, "CLOSED");
  assert.equal(p.unrealizedProfitLoss, null);
  const closedAt = p.closedAt!.getTime();
  await recordDemoPositionGone(U, mine.id, new Date(now.getTime() + 60_000));
  assert.equal((await pos(mine.id)).closedAt!.getTime(), closedAt, "an already closed row keeps its close time");
});

test("broker rejection hints", () => {
  assert.match(brokerRejectionHint("TRADE_RETCODE_INVALID_VOLUME", null), /Lot size/);
  assert.match(brokerRejectionHint(null, "Market closed"), /Market is closed/);
  assert.match(brokerRejectionHint("NO_MONEY", null), /free margin/);
  assert.match(brokerRejectionHint(null, "requote"), /Price changed/);
  assert.match(brokerRejectionHint(null, "Invalid stops"), /too close/);
  assert.match(brokerRejectionHint("AUTO_TRADING_DISABLED", null), /AutoTrading/);
  assert.equal(brokerRejectionHint(null, "weird"), "weird");
  assert.match(brokerRejectionHint(null, null), /Broker rejected/);
});
