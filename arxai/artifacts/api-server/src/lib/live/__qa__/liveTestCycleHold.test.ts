// Live Test Cycle forward-test hold + one-winner close claim + background
// advancer. DB tests: the trade pipeline and the broker position lookup are
// stubbed (no order is ever drafted for real); the cycle state machine,
// the close claim and the status compare-and-set run against Postgres.
//
// Run: pnpm run test:live-test-cycle-hold

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

type Pos = { closedAt: Date | null; lastSyncedAt: Date | null } | null;
const S = {
  drafts: 0,
  draftDelayMs: 0,
  pos: null as Pos,
};

const realPipeline = await import("../../tradeEngine/pipeline.js");
mock.module("../../tradeEngine/pipeline.js", {
  namedExports: {
    ...realPipeline,
    draftTrade: async () => {
      S.drafts++;
      const n = S.drafts;
      if (S.draftDelayMs) await new Promise((r) => setTimeout(r, S.draftDelayMs));
      return { ok: true, command: { commandId: `qa-close-${process.pid}-${Date.now()}-${n}` } };
    },
    confirmTrade: async () => ({ ok: true }),
    dispatchTrade: async () => ({ ok: true }),
  },
});
const realPos = await import("../../positions/livePositionByTicket.js");
mock.module("../../positions/livePositionByTicket.js", {
  namedExports: {
    ...realPos,
    findLivePositionByTicket: async () => (S.pos ? { ok: true, row: S.pos } : { ok: false, reason: "NOT_FOUND" }),
  },
});

const { db, arxLiveTestCyclesTable, liveTradingAuditTable } = await import("@workspace/db");
const { eq, inArray, sql } = await import("drizzle-orm");
const C = await import("../liveTestCycle.js");
const W = await import("../liveTestCycleWorker.js");
const R = await import("../../../routes/liveTestCycle.js");

const U = 880_000_000 + (process.pid % 100_000) * 2;
const U2 = U + 1; // single-flight: one open cycle per user
let seq = 0;

async function cycle(over: Partial<typeof arxLiveTestCyclesTable.$inferInsert> = {}) {
  const cycleId = `lvtc_qa_${process.pid}_${++seq}`;
  const [row] = await db.insert(arxLiveTestCyclesTable).values({
    cycleId, userId: U, status: "OPEN_FILLED", symbol: "EURUSD", side: "BUY",
    requestedVolume: 0.01, stopLoss: 1.05, openCommandId: `qa-open-${cycleId}`,
    openBrokerTicket: `9${seq}${process.pid}`, openFillPrice: 1.1,
    brokerOpenAt: new Date(), holdSeconds: 0, ...over,
  }).returning();
  return row!;
}
const minsAgo = (m: number) => new Date(Date.now() - m * 60_000);
async function reload(cycleId: string) {
  const [r] = await db.select().from(arxLiveTestCyclesTable).where(eq(arxLiveTestCyclesTable.cycleId, cycleId));
  return r!;
}
async function clean() {
  await db.delete(arxLiveTestCyclesTable).where(inArray(arxLiveTestCyclesTable.userId, [U, U2]));
  await db.delete(liveTradingAuditTable).where(sql`${liveTradingAuditTable.metadata} ->> 'userId' in (${String(U)}, ${String(U2)})`);
}

beforeEach(async () => { S.drafts = 0; S.draftDelayMs = 0; S.pos = null; await clean(); });
after(clean);

test("a 25-minute hold: no close is drafted while the hold runs", async () => {
  const c = await cycle({ holdSeconds: 25 * 60, brokerOpenAt: minsAgo(5) });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 0);
  assert.equal(r?.status, "OPEN_FILLED");
  assert.equal(r?.closeCommandId, null);
  assert.equal(r?.closeClaimedAt, null);
});

test("the close is queued once the hold has elapsed", async () => {
  const c = await cycle({ holdSeconds: 25 * 60, brokerOpenAt: minsAgo(26) });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 1);
  assert.equal(r?.status, "CLOSE_DISPATCHED");
  assert.ok(r?.closeCommandId?.startsWith("qa-close-"));
  assert.ok(r?.closeClaimedAt instanceof Date);
});

test("hold 0 keeps the original behaviour: close on fill", async () => {
  const c = await cycle({ holdSeconds: 0, brokerOpenAt: new Date() });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 1);
  assert.equal(r?.status, "CLOSE_DISPATCHED");
});

test("holdEndsAt is the fill time plus the hold", () => {
  const t = new Date("2026-12-07T10:00:00Z");
  assert.equal(C.holdEndsAt({ brokerOpenAt: t, holdSeconds: 1500 })?.toISOString(), "2026-12-07T10:25:00.000Z");
  assert.equal(C.holdEndsAt({ brokerOpenAt: null, holdSeconds: 1500 }), null);
});

test("a UI poll and the worker racing: exactly one close is drafted", async () => {
  const c = await cycle({ holdSeconds: 60, brokerOpenAt: minsAgo(2) });
  S.draftDelayMs = 150;
  const rs = await Promise.all([
    C.advanceCycle({ userId: U, cycleId: c.cycleId }),
    C.advanceCycle({ userId: U, cycleId: c.cycleId }),
    C.advanceCycle({ userId: U, cycleId: c.cycleId }),
  ]);
  assert.equal(S.drafts, 1, "only the claim winner drafts a close");
  const final = await reload(c.cycleId);
  assert.equal(final.status, "CLOSE_DISPATCHED");
  assert.ok(final.closeCommandId);
  assert.ok(rs.every((r) => r !== null));
});

test("closed at the broker during the hold: no close is sent, operator review", async () => {
  const c = await cycle({ holdSeconds: 25 * 60, brokerOpenAt: minsAgo(10) });
  const closedAt = minsAgo(1);
  S.pos = { closedAt, lastSyncedAt: closedAt };
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 0);
  assert.equal(r?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(r?.closeRejectionReason, "POSITION_CLOSED_AT_BROKER_DURING_HOLD");
  assert.equal(r?.positionRemovedAt?.getTime(), closedAt.getTime());
  const [a] = await db.select().from(liveTradingAuditTable)
    .where(sql`${liveTradingAuditTable.eventType} = 'LIVE_TEST_CYCLE_CLOSED_DURING_HOLD' and ${liveTradingAuditTable.metadata} ->> 'cycleId' = ${c.cycleId}`);
  assert.ok(a, "audit row written");
});

test("an open position during the hold only records detection", async () => {
  const c = await cycle({ holdSeconds: 25 * 60, brokerOpenAt: minsAgo(1) });
  const seen = minsAgo(0.5);
  S.pos = { closedAt: null, lastSyncedAt: seen };
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 0);
  assert.equal(r?.status, "OPEN_FILLED");
  assert.equal(r?.positionDetectedAt?.getTime(), seen.getTime());
});

test("a fresh claim held by another caller: this caller sends nothing", async () => {
  const c = await cycle({ holdSeconds: 60, brokerOpenAt: minsAgo(5), closeClaimedAt: new Date(Date.now() - 10_000) });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 0);
  assert.equal(r?.status, "OPEN_FILLED");
});

test("an abandoned claim (no close recorded) goes to operator review, never a second close", async () => {
  const c = await cycle({ holdSeconds: 60, brokerOpenAt: minsAgo(10), closeClaimedAt: minsAgo(3) });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(S.drafts, 0);
  assert.equal(r?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(r?.closeRejectionReason, "CLOSE_CLAIM_ABANDONED");
});

test("worker sweep: closes an elapsed hold without any page open; leaves terminal and held cycles", async () => {
  const due = await cycle({ holdSeconds: 25 * 60, brokerOpenAt: minsAgo(25.5) });
  const holding = await cycle({ userId: U2, holdSeconds: 25 * 60, brokerOpenAt: minsAgo(3) });
  const done = await cycle({ status: "COMPLETED", holdSeconds: 0 });
  const r = await W.runLiveTestCycleSweepOnce();
  assert.ok(r.checked >= 2);
  assert.equal(r.errors, 0);
  assert.equal(S.drafts, 1);
  assert.equal((await reload(due.cycleId)).status, "CLOSE_DISPATCHED");
  assert.equal((await reload(holding.cycleId)).status, "OPEN_FILLED");
  assert.equal((await reload(done.cycleId)).status, "COMPLETED");
});

test("worker enable flag: absent = on; 0/false/off/no = off", () => {
  assert.equal(W.liveTestCycleWorkerEnabled(undefined), true);
  for (const v of ["0", "false", "OFF", " no "]) assert.equal(W.liveTestCycleWorkerEnabled(v), false);
  assert.equal(W.liveTestCycleWorkerEnabled("1"), true);
});

test("route input: hold is a whole number of minutes from 0 to the max", () => {
  const base = { side: "BUY" as const, stopLoss: 1.05, takeProfit: null };
  assert.equal(R.validInput({ ...base, holdMinutes: 25 }).ok, true);
  assert.equal(R.validInput({ ...base, holdMinutes: 0 }).ok, true);
  assert.equal(R.validInput({ ...base, holdMinutes: C.LIVE_TEST_CYCLE_MAX_HOLD_MINUTES }).ok, true);
  for (const bad of [-1, C.LIVE_TEST_CYCLE_MAX_HOLD_MINUTES + 1, 2.5, Number.NaN]) {
    const v = R.validInput({ ...base, holdMinutes: bad });
    assert.equal(v.ok, false, String(bad));
    assert.equal((v as { error?: string }).error, "HOLD_MINUTES_INVALID");
  }
});
