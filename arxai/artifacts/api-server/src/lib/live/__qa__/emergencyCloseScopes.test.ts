// Operator emergency close (runEmergencyClose): scope → open positions
// (ticket / user / allocation / all_shared / all), one close per position
// through the staged LIVE pipeline, and a per-ticket outcome that always
// carries the reason a close did not queue. DB test: the staged pipeline and
// the open-position read model are stubbed (no command is ever drafted for
// real); the slot-allocation ownership lookup runs against Postgres.
//
// Run: pnpm run test:emergency-close-scopes

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, before, after } from "node:test";
import assert from "node:assert/strict";

type Pos = { id: number; userId: number; brokerTicket: string; symbol: string; side: string; volume: number };
const S = {
  positions: [] as Pos[],
  drafts: [] as Array<Record<string, unknown>>,
  outcome: {} as Record<string, { draft?: unknown; confirm?: unknown; dispatch?: unknown; throws?: boolean }>,
};
let seq = 0;

const realPipeline = await import("../../tradeEngine/pipeline.js");
mock.module("../../tradeEngine/pipeline.js", {
  namedExports: {
    ...realPipeline,
    draftTrade: async (_r: unknown, a: Record<string, unknown>) => {
      S.drafts.push(a);
      const o = S.outcome[String(a.brokerTicket)];
      if (o?.throws) throw new Error("db connection reset");
      return o?.draft ?? { ok: true, command: { commandId: `qa-ec-${a.brokerTicket}-${++seq}` } };
    },
    confirmTrade: async (_r: unknown, a: { commandId: string }) => S.outcome[a.commandId.split("-")[2]!]?.confirm ?? { ok: true },
    dispatchTrade: async (_r: unknown, a: { commandId: string }) => S.outcome[a.commandId.split("-")[2]!]?.dispatch ?? { ok: true },
  },
});
const realOpen = await import("../../positions/openPositions.js");
mock.module("../../positions/openPositions.js", {
  namedExports: {
    ...realOpen,
    selectLiveOpenPositions: async (_c: unknown, o: { userId: number; tickets?: string[] }) =>
      S.positions.filter((p) => p.userId === o.userId && (!o.tickets || o.tickets.includes(p.brokerTicket))),
    selectLiveOpenPositionsForAllUsers: async () => S.positions,
  },
});

const { db, userSlotAllocationTable } = await import("@workspace/db");
const { inArray } = await import("drizzle-orm");
const E = await import("../emergencyClose.js");

const A = 882_000_000 + (process.pid % 100_000) * 3; // allocated (shared master)
const B = A + 1; // allocated
const N = A + 2; // no allocation
let allocA = 0;

before(async () => {
  await db.delete(userSlotAllocationTable).where(inArray(userSlotAllocationTable.userId, [A, B, N]));
  const rows = await db.insert(userSlotAllocationTable).values([{ userId: A }, { userId: B }]).returning({ id: userSlotAllocationTable.id, userId: userSlotAllocationTable.userId });
  allocA = rows.find((r) => r.userId === A)!.id;
});
beforeEach(() => {
  S.drafts = []; S.outcome = {};
  S.positions = [
    { id: 1, userId: A, brokerTicket: "101", symbol: "EURUSD", side: "buy", volume: 0.1 },
    { id: 2, userId: A, brokerTicket: "102", symbol: "XAUUSD", side: "SELL", volume: 0.02 },
    { id: 3, userId: B, brokerTicket: "201", symbol: "GBPUSD", side: "sell", volume: 0.5 },
    { id: 4, userId: N, brokerTicket: "301", symbol: "USDJPY", side: "BUY", volume: 1 },
  ];
});
after(async () => {
  await db.delete(userSlotAllocationTable).where(inArray(userSlotAllocationTable.userId, [A, B, N]));
});

const tickets = (s: { results: Array<{ brokerTicket: string }> }) => s.results.map((r) => r.brokerTicket).sort();

test("ticket scope closes only that ticket of that user", async () => {
  const s = await E.runEmergencyClose({ kind: "ticket", userId: A, brokerTicket: "102" }, "admin_kill");
  assert.deepEqual(tickets(s), ["102"]);
  assert.equal(s.scope, "ticket");
  const d = S.drafts[0]!;
  assert.deepEqual([d.commandType, d.positionRowId, d.side, d.volume, d.sourcePage, d.killSwitchCloseBypass],
    ["CLOSE_LIVE_POSITION", 2, "SELL", 0.02, "admin_kill", null]);
  assert.equal((await E.runEmergencyClose({ kind: "ticket", userId: B, brokerTicket: "102" }, "x")).totalOpenMatched, 0, "another user's ticket matches nothing");
});

test("user and allocation scopes close exactly the owner's positions", async () => {
  assert.deepEqual(tickets(await E.runEmergencyClose({ kind: "user", userId: A }, "x")), ["101", "102"]);
  assert.deepEqual(tickets(await E.runEmergencyClose({ kind: "allocation", allocationId: allocA }, "x")), ["101", "102"]);
  assert.equal((await E.runEmergencyClose({ kind: "allocation", allocationId: -1 }, "x")).totalOpenMatched, 0);
});

test("a non-positive or fractional owner id matches nothing", async () => {
  for (const userId of [0, -5, 1.5]) {
    assert.equal((await E.runEmergencyClose({ kind: "user", userId }, "x")).totalOpenMatched, 0);
    assert.equal((await E.runEmergencyClose({ kind: "ticket", userId, brokerTicket: "101" }, "x")).totalOpenMatched, 0);
  }
  assert.deepEqual(S.drafts, []);
});

test("all_shared closes only users with a slot allocation; all closes everything", async () => {
  const shared = await E.runEmergencyClose({ kind: "all_shared" }, "x");
  assert.deepEqual(tickets(shared), ["101", "102", "201"]);
  const all = await E.runEmergencyClose({ kind: "all" }, "x");
  assert.deepEqual(tickets(all), ["101", "102", "201", "301"]);
  assert.equal(all.queued, 4);
});

test("the kill-switch close bypass is passed to every draft", async () => {
  const bypass = { reason: "operator emergency", actorUserId: 1 } as never;
  await E.runEmergencyClose({ kind: "user", userId: A }, "admin_kill", { killSwitchBypass: bypass });
  assert.ok(S.drafts.length === 2 && S.drafts.every((d) => d.killSwitchCloseBypass === bypass));
});

test("each close's outcome is its own: draft refusal, confirm refusal, BLOCKED dispatch with its gate, and a throw", async () => {
  S.outcome["101"] = { draft: { ok: false, reason: "POSITION_ALREADY_CLOSING" } };
  S.outcome["102"] = { confirm: { ok: false, reason: "BAD_STATE" } };
  S.outcome["201"] = { dispatch: { ok: false, reason: "LIVE_BLOCKED", primaryReason: "BRIDGE_HEARTBEAT_STALE", blockReasons: ["BRIDGE_HEARTBEAT_STALE"] } };
  S.outcome["301"] = { throws: true };
  const s = await E.runEmergencyClose({ kind: "all" }, "x");
  assert.deepEqual([s.totalOpenMatched, s.queued, s.blocked, s.errored], [4, 0, 3, 1]);
  const by = Object.fromEntries(s.results.map((r) => [r.brokerTicket, r]));
  assert.deepEqual([by["101"]!.outcome, by["101"]!.reason, by["101"]!.commandId], ["BLOCKED", "POSITION_ALREADY_CLOSING", null]);
  assert.deepEqual([by["102"]!.outcome, by["102"]!.reason], ["BLOCKED", "BAD_STATE"]);
  assert.ok(by["102"]!.commandId);
  // A blocked dispatch names the gate that blocked it, not only "LIVE_BLOCKED":
  // the operator must see why an emergency close did not queue.
  assert.deepEqual([by["201"]!.outcome, by["201"]!.reason], ["BLOCKED", "BRIDGE_HEARTBEAT_STALE"]);
  assert.equal(by["301"]!.outcome, "ERROR");
  assert.match(by["301"]!.reason!, /db connection reset/);
});
