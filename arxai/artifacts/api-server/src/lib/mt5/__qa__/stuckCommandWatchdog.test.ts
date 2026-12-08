// Stuck-command watchdog against Postgres: a legacy command with no broker
// callback past 5 minutes is failed (with its trade action, timeline and a
// notification); the mirror of a LIVE command is only marked 'unknown'.
//
// Run: pnpm run test:stuck-command-watchdog

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db, usersTable, mt5CommandsTable, tradeActionRequestsTable, notificationsTable, tradeDecisionTimelineTable } from "@workspace/db";
import { sweepStuckCommands, isLiveBridgeMirrorPayload, LIVE_MIRROR_UNKNOWN_STATUS } from "../stuckCommandWatchdog.js";
import { withCompetingWrite } from "../../live/__qa__/competingWrite.js";

const EMAIL = `qa-wd-${process.pid}-${Date.now()}@example.test`;
let U = 0; let seq = 0;
const NOW = new Date();
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

async function cleanup() {
  const [u] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL));
  if (!u) return;
  await db.delete(notificationsTable).where(eq(notificationsTable.userId, u.id));
  await db.delete(tradeDecisionTimelineTable).where(eq(tradeDecisionTimelineTable.userId, u.id));
  await db.delete(tradeActionRequestsTable).where(eq(tradeActionRequestsTable.userId, u.id));
  await db.delete(mt5CommandsTable).where(eq(mt5CommandsTable.userId, u.id));
  await db.delete(usersTable).where(eq(usersTable.id, u.id));
}
before(async () => {
  await cleanup();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: EMAIL, role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  U = u!.id;
});
after(cleanup);

async function command(o: Partial<typeof mt5CommandsTable.$inferInsert> = {}) {
  const [c] = await db.insert(mt5CommandsTable).values({
    userId: U, action: "OPEN", symbol: "EURUSD", side: "BUY", lot: 0.1, status: "sent", createdAt: minsAgo(10), ...o,
  } as typeof mt5CommandsTable.$inferInsert).returning();
  return c!;
}
async function action(commandId: number, status: string) {
  const [a] = await db.insert(tradeActionRequestsTable).values({
    userId: U, tradeKey: `wd-k${++seq}`, tradeCommandId: commandId, actionType: "OPEN_TRADE",
    requestedMode: "DEMO", symbol: "EURUSD", side: "BUY", lotSize: 0.1, status,
  } as typeof tradeActionRequestsTable.$inferInsert).returning();
  return a!;
}
const cmdRow = async (id: number) => (await db.select().from(mt5CommandsTable).where(eq(mt5CommandsTable.id, id)))[0]!;
const actRow = async (id: number) => (await db.select().from(tradeActionRequestsTable).where(eq(tradeActionRequestsTable.id, id)))[0]!;

test("isLiveBridgeMirrorPayload", () => {
  assert.equal(isLiveBridgeMirrorPayload({ bridged: "LIVE_PHASE_B", liveCommandId: "x" }), true);
  for (const p of [null, undefined, "s", [], {}, { bridged: "LIVE_PHASE_B" }, { bridged: "X", liveCommandId: "x" }, { bridged: "LIVE_PHASE_B", liveCommandId: 7 }]) {
    assert.equal(isLiveBridgeMirrorPayload(p), false, JSON.stringify(p));
  }
});

test("one sweep: stale legacy commands fail and cascade; live mirrors go 'unknown'; fresh, terminal and already-swept rows are untouched", async () => {
  const stale = await command();
  const staleAction = await action(stale.id, "sent_to_mt5");
  const kept = await command({ status: "claimed", errorMessage: "ea said nothing", errorCode: "E1" });
  const doneAction = await action(kept.id, "executed");
  const mirror = await command({ status: "PENDING", payload: { bridged: "LIVE_PHASE_B", liveCommandId: "lc-1" } });
  const mirrorAction = await action(mirror.id, "sent_to_mt5");
  const fresh = await command({ createdAt: minsAgo(2) });
  const finished = await command({ status: "completed" });
  const swept = await command({ staleAt: minsAgo(1) });

  const r = await sweepStuckCommands(NOW);
  assert.ok(r.marked >= 2);
  assert.ok(r.markedUnknown >= 1);
  assert.equal(r.errors, 0);

  const s = await cmdRow(stale.id);
  assert.deepEqual([s.status, s.errorCode, s.errorMessage], ["failed", "WATCHDOG_STALE", "watchdog_marked_stale_command_no_broker_callback"]);
  assert.ok(s.failedAt && s.staleAt);
  const sa = await actRow(staleAction.id);
  assert.deepEqual([sa.status, sa.errorCode], ["failed", "WATCHDOG_STALE"]);
  assert.ok(sa.staleAt);
  const n = await db.select().from(notificationsTable).where(eq(notificationsTable.userId, U));
  assert.equal(n.length, 1, "one notification, for the cascaded action only");
  assert.equal(n[0]!.dedupeKey, `tac_stale:${U}:${stale.id}`);
  const tl = await db.select().from(tradeDecisionTimelineTable).where(eq(tradeDecisionTimelineTable.userId, U));
  assert.equal(tl.length, 1);

  const k = await cmdRow(kept.id);
  assert.deepEqual([k.status, k.errorMessage, k.errorCode], ["failed", "ea said nothing", "E1"], "existing diagnostics are kept");
  assert.equal((await actRow(doneAction.id)).status, "executed", "a terminal action is never cascaded");

  const m = await cmdRow(mirror.id);
  assert.equal(m.status, LIVE_MIRROR_UNKNOWN_STATUS);
  assert.equal(m.failedAt, null, "no fabricated failure for a live order");
  assert.equal(m.errorCode, null);
  assert.ok(m.staleAt);
  assert.equal((await actRow(mirrorAction.id)).status, "sent_to_mt5", "no cascade from a live mirror");

  assert.equal((await cmdRow(fresh.id)).status, "sent");
  assert.equal((await cmdRow(finished.id)).status, "completed");
  assert.equal((await cmdRow(swept.id)).status, "sent");

  const again = await sweepStuckCommands(NOW);
  for (const id of [stale.id, mirror.id]) assert.ok((await cmdRow(id)).staleAt);
  assert.equal((await db.select().from(notificationsTable).where(eq(notificationsTable.userId, U))).length, 1, "no repeat notification");
  void again;
});

test("an EA result that lands mid-sweep wins: the command and its action are left as reported", async () => {
  const c = await command({ createdAt: minsAgo(30) });
  const a = await action(c.id, "sent_to_mt5");
  const r = await withCompetingWrite(
    "update mt5_commands set status = 'executed' where id = $1", [c.id],
    () => sweepStuckCommands(new Date()),
  );
  assert.equal((await cmdRow(c.id)).status, "executed", "never overwritten to failed");
  assert.equal((await cmdRow(c.id)).failedAt, null);
  assert.equal((await actRow(a.id)).status, "sent_to_mt5", "no failed cascade to the action");
  const notes = await db.select().from(notificationsTable).where(eq(notificationsTable.dedupeKey, `tac_stale:${U}:${c.id}`));
  assert.equal(notes.length, 0, "no timeout notification");
  assert.ok(r.scanned >= 1);
});
