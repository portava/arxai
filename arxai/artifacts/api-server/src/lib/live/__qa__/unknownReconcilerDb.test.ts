// UNKNOWN-command reconciler against Postgres: evidence gathering, the
// two-hop status envelope, reservation settlement and the persisted
// reconciliation_runs verdicts. The pure classifier is pinned separately in
// unknownReconciler.test.ts; this file proves the runner wires it to the DB.
//
// execution_events is append-only: rows this file writes are left in place.
//
// Run: pnpm run test:unknown-reconciler-db

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, sql } from "drizzle-orm";
import {
  db, usersTable, arxLiveCommandsTable, arxLivePositionsTable, mt5ConnectionTable,
} from "@workspace/db";
import { reconcileUnknownCommands, RECONCILED_FILLED_EVENT, RECONCILED_ABSENT_EVENT, RECONCILIATION_ESCALATED_EVENT } from "../unknownReconciler.js";
import { appendExecutionEvidence } from "../executionEvidence.js";

const TAG = `qa-unk-${process.pid}-${Date.now()}`;
const EMAILS = [`${TAG}-a@example.test`, `${TAG}-b@example.test`];
let U = 0; let OTHER = 0; let seq = 0;
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms);

async function userIds() {
  return (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((r) => r.id);
}
async function cleanup() {
  const ids = await userIds();
  if (!ids.length) return;
  await db.execute(sql`delete from arx_dispatch_exposure_reservations where user_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
  await db.execute(sql`delete from reconciliation_runs where user_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
  await db.delete(arxLivePositionsTable).where(inArray(arxLivePositionsTable.userId, ids));
  // execution_events is append-only (vault guard): evidence rows stay.
  await db.delete(arxLiveCommandsTable).where(inArray(arxLiveCommandsTable.userId, ids));
  await db.delete(mt5ConnectionTable).where(inArray(mt5ConnectionTable.userId, ids));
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

async function bridge(userId: number, snapshotAt: Date | null) {
  const [c] = await db.insert(mt5ConnectionTable)
    .values({ userId, status: "connected", lastPositionsSnapshotAt: snapshotAt } as typeof mt5ConnectionTable.$inferInsert)
    .returning({ id: mt5ConnectionTable.id });
  return c!.id;
}

async function unknownCmd(o: Partial<typeof arxLiveCommandsTable.$inferInsert> = {}) {
  const commandId = `${TAG}-cmd-${++seq}`;
  const [row] = await db.insert(arxLiveCommandsTable).values({
    commandId, userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", symbol: "EURUSD", side: "BUY",
    orderType: "MARKET_BUY", requestedVolume: 0.05, status: "LIVE_UNKNOWN",
    sentToMt5At: ago(10 * 60_000), pickedByEaAt: ago(10 * 60_000), ...o,
  } as typeof arxLiveCommandsTable.$inferInsert).returning();
  return row!;
}
async function reserve(userId: number, commandId: string) {
  await db.execute(sql`insert into arx_dispatch_exposure_reservations (user_id, command_id, symbol, lot_size, status)
    values (${userId}, ${commandId}, 'EURUSD', 0.05, 'RESERVED')`);
}
async function reservationStatus(commandId: string) {
  const r = await db.execute(sql`select status from arx_dispatch_exposure_reservations where command_id = ${commandId}`);
  return ((r as unknown as { rows: Array<{ status: string }> }).rows[0])?.status ?? null;
}
async function events(commandRowId: number) {
  const r = await db.execute(sql`select event_type, payload from execution_events where command_id = ${commandRowId} order by sequence_no`);
  return (r as unknown as { rows: Array<{ event_type: string; payload: Record<string, unknown> }> }).rows;
}
async function status(commandId: string) {
  const [r] = await db.select().from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, commandId));
  return r!;
}
async function position(o: Partial<typeof arxLivePositionsTable.$inferInsert>) {
  await db.insert(arxLivePositionsTable).values({
    userId: U, bridgeConnectionId: 0, brokerTicket: `T${++seq}`, symbol: "EURUSD", side: "BUY",
    volume: 0.05, entryPrice: 1.1, openedAt: ago(9 * 60_000), ...o,
  } as typeof arxLivePositionsTable.$inferInsert);
}
async function wipeUserRows() {
  await db.delete(arxLivePositionsTable).where(inArray(arxLivePositionsTable.userId, [U, OTHER]));
  await db.delete(arxLiveCommandsTable).where(inArray(arxLiveCommandsTable.userId, [U, OTHER]));
}

test("the EA's retained late result with a ticket resolves FILLED in two hops and fulfils the reservation", async () => {
  await wipeUserRows();
  const cmd = await unknownCmd();
  await reserve(U, cmd.commandId);
  await appendExecutionEvidence({
    commandRowId: cmd.id, source: "ea", eventType: "LATE_RESULT_RETAINED", occurredAt: ago(60_000),
    payload: { reportedOutcome: "LIVE_FILLED", brokerTicket: "880011", fillPrice: 1.1012, executedVolume: 0.05 },
  });
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.deepEqual(r.resolvedFilled, [cmd.commandId]);
  assert.equal(r.ok, true);
  const s = await status(cmd.commandId);
  assert.equal(s.status, "LIVE_FILLED");
  assert.equal(s.brokerTicket, "880011");
  assert.equal(s.fillPrice, 1.1012);
  assert.equal(s.executedVolume, 0.05);
  const ev = (await events(cmd.id)).map((e) => e.event_type);
  assert.deepEqual(ev, ["LATE_RESULT_RETAINED", RECONCILIATION_ESCALATED_EVENT, RECONCILED_FILLED_EVENT]);
  assert.equal(await reservationStatus(cmd.commandId), "FULFILLED");
});

test("a position linked to the command resolves FILLED without inventing a fill price", async () => {
  await wipeUserRows();
  const cmd = await unknownCmd({ status: "LIVE_RECONCILIATION_REQUIRED" });
  await position({ sourceCommandId: cmd.commandId, brokerTicket: "770022", volume: 0.03 });
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.deepEqual(r.resolvedFilled, [cmd.commandId]);
  const s = await status(cmd.commandId);
  assert.equal(s.status, "LIVE_FILLED");
  assert.equal(s.brokerTicket, "770022");
  assert.equal(s.executedVolume, 0.03, "partial fill volume comes from the position");
  assert.equal(s.fillPrice, null);
  // Already in RECONCILIATION_REQUIRED: one hop, no escalation event.
  assert.deepEqual((await events(cmd.id)).map((e) => e.event_type), [RECONCILED_FILLED_EVENT]);
});

test("a position matching the recorded broker ticket resolves FILLED", async () => {
  await wipeUserRows();
  const cmd = await unknownCmd({ brokerTicket: "660033" });
  await position({ brokerTicket: "660033" });
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.deepEqual(r.resolvedFilled, [cmd.commandId]);
  assert.equal((await status(cmd.commandId)).status, "LIVE_FILLED");
});

test("a fresh complete snapshot without the order proves absence: FAILED, reservation released", async () => {
  await wipeUserRows();
  const conn = await bridge(U, ago(60_000));
  const cmd = await unknownCmd({ bridgeConnectionId: conn });
  await reserve(U, cmd.commandId);
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.deepEqual(r.resolvedAbsent, [cmd.commandId]);
  const s = await status(cmd.commandId);
  assert.equal(s.status, "LIVE_FAILED");
  assert.equal(s.rejectionReason, "RECONCILED_ABSENT_AFTER_FRESH_SNAPSHOT");
  const ev = await events(cmd.id);
  assert.equal(ev.at(-1)?.event_type, RECONCILED_ABSENT_EVENT);
  assert.equal(ev.at(-1)?.payload["reservationSettlement"], "RELEASE");
  assert.equal(await reservationStatus(cmd.commandId), "RELEASED");
});

test("holds, never guesses: stale snapshot, snapshot before pickup, no bridge, close command, unlinked look-alike", async () => {
  await wipeUserRows();
  const stale = await unknownCmd({ bridgeConnectionId: await bridge(U, ago(20 * 60_000)), pickedByEaAt: ago(30 * 60_000), sentToMt5At: ago(30 * 60_000) });
  const early = await unknownCmd({ bridgeConnectionId: await bridge(U, ago(9 * 60_000 + 50_000)) });
  const noBridge = await unknownCmd();
  const close = await unknownCmd({ commandType: "CLOSE_LIVE_POSITION", brokerTicket: "550044" });
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  const held = Object.fromEntries(r.held.map((h) => [h.commandId, h.reason]));
  assert.equal(held[stale.commandId], "SNAPSHOT_STALE");
  assert.equal(held[early.commandId], "SNAPSHOT_PREDATES_COMMAND");
  assert.equal(held[noBridge.commandId], "NO_COMPLETE_SNAPSHOT");
  assert.equal(held[close.commandId], "NON_ENTRY_COMMAND_REQUIRES_OPERATOR");
  for (const c of [stale, early, noBridge, close]) assert.equal((await status(c.commandId)).status, "LIVE_UNKNOWN");
  assert.equal(r.resolvedAbsent.length + r.resolvedFilled.length, 0);

  await wipeUserRows();
  const amb = await unknownCmd({ bridgeConnectionId: await bridge(U, ago(60_000)) });
  await position({ sourceCommandId: null, openedAt: ago(9 * 60_000) });
  const r2 = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.deepEqual(r2.held, [{ commandId: amb.commandId, reason: "AMBIGUOUS_POSITION_MATCH" }]);
  assert.equal((await status(amb.commandId)).status, "LIVE_UNKNOWN", "an orphan position is never auto-claimed");
});

test("a ticketless late 'success' conflicts and holds", async () => {
  await wipeUserRows();
  const cmd = await unknownCmd({ bridgeConnectionId: await bridge(U, ago(60_000)) });
  await appendExecutionEvidence({
    commandRowId: cmd.id, source: "ea", eventType: "LATE_RESULT_RETAINED", occurredAt: ago(60_000),
    payload: { reportedOutcome: "LIVE_FILLED", brokerTicket: "" },
  });
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.deepEqual(r.held, [{ commandId: cmd.commandId, reason: "CONFLICTING_EVIDENCE_TICKETLESS_SUCCESS" }]);
});

test("the user scope leaves other traders' commands alone", async () => {
  await wipeUserRows();
  const mine = await unknownCmd({ brokerTicket: "440055" });
  await position({ brokerTicket: "440055" });
  const theirs = await unknownCmd({ userId: OTHER, brokerTicket: "440066" });
  await position({ userId: OTHER, brokerTicket: "440066" });
  const r = await reconcileUnknownCommands({ userId: U, now: NOW });
  assert.equal(r.checked, 1);
  assert.deepEqual(r.resolvedFilled, [mine.commandId]);
  assert.equal((await status(theirs.commandId)).status, "LIVE_UNKNOWN");
});

test("reconciliation_runs records each pass with honest match verdicts", async () => {
  type Run = { status: string; positions_match: boolean | null; orders_match: boolean | null; completed_at: Date | null; mismatch_summary: Record<string, unknown> };
  const runRow = async (id: number | null) => {
    assert.ok(id != null, "a run row is opened");
    const r = await db.execute(sql`select status, positions_match, orders_match, completed_at, mismatch_summary from reconciliation_runs where id = ${id}`);
    return (r as unknown as { rows: Run[] }).rows[0]!;
  };

  await wipeUserRows();
  const filled = await unknownCmd({ brokerTicket: "330077" });
  await position({ brokerTicket: "330077" });
  const clean = await runRow((await reconcileUnknownCommands({ userId: U, now: NOW })).runRowId);
  assert.equal(clean.status, "COMPLETED");
  assert.equal(clean.positions_match, true);
  assert.equal(clean.orders_match, true);
  assert.ok(clean.completed_at);
  assert.deepEqual(clean.mismatch_summary["resolvedFilled"], [filled.commandId]);

  await wipeUserRows();
  await unknownCmd(); // no snapshot → held
  const held = await runRow((await reconcileUnknownCommands({ userId: U, now: NOW })).runRowId);
  assert.equal(held.positions_match, true);
  assert.equal(held.orders_match, false, "a held command means orders are not reconciled");

  await wipeUserRows();
  await unknownCmd({ bridgeConnectionId: await bridge(U, ago(60_000)) });
  await position({ sourceCommandId: null, openedAt: ago(9 * 60_000) });
  const amb = await runRow((await reconcileUnknownCommands({ userId: U, now: NOW })).runRowId);
  assert.equal(amb.positions_match, false, "an ambiguous position is a verified mismatch");

  await wipeUserRows();
  const none = await runRow((await reconcileUnknownCommands({ userId: U, now: NOW })).runRowId);
  assert.equal(none.status, "COMPLETED");
  assert.equal(none.orders_match, true);
});

test("a command that left the epistemic state mid-run is reported, not overwritten", async () => {
  await wipeUserRows();
  const cmd = await unknownCmd({ brokerTicket: "220088" });
  await position({ brokerTicket: "220088" });
  // Simulate a concurrent writer: the row is no longer UNKNOWN when the CAS lands.
  const trigger = `qa_unk_race_${process.pid}`;
  await db.execute(sql.raw(`create or replace function ${trigger}() returns trigger language plpgsql as $$
    begin if new.status = 'LIVE_RECONCILIATION_REQUIRED' and old.command_id = '${cmd.commandId}' then
      return null; end if; return new; end $$;`));
  await db.execute(sql.raw(`create trigger ${trigger} before update on arx_live_commands for each row execute function ${trigger}()`));
  try {
    const r = await reconcileUnknownCommands({ userId: U, now: NOW });
    assert.deepEqual(r.errors, [{ commandId: cmd.commandId, error: "ESCALATION_CAS_LOST" }]);
    assert.equal(r.ok, false);
    assert.equal((await status(cmd.commandId)).status, "LIVE_UNKNOWN");
  } finally {
    await db.execute(sql.raw(`drop trigger if exists ${trigger} on arx_live_commands`));
    await db.execute(sql.raw(`drop function if exists ${trigger}()`));
  }
});

