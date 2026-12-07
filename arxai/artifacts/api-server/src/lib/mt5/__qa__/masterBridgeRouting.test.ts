// Routing-aware demo dispatch gate + master exposure cap + order comment.
// Routing, the per-user gate, demo verification, arming and the duplicate-EA
// probe are stubbed; the master bridge is a real mt5_connection row and the
// exposure cap reads real attribution rows.
//
// Run: pnpm run test:master-bridge-routing

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

type Routing = Record<string, unknown>;
const S = {
  routing: {} as Routing,
  verified: true,
  armed: true,
  dup: { suspected: false, reason: null as string | null },
  userGateCalls: 0,
};

const realRouting = await import("../../adminTrading/routingResolver.js");
mock.module("../../adminTrading/routingResolver.js", {
  namedExports: { ...realRouting, resolveRouting: async () => S.routing },
});
const realGate = await import("../demoDispatchGate.js");
mock.module("../demoDispatchGate.js", {
  namedExports: {
    ...realGate,
    evaluatePerUserDispatchGate: async () => {
      S.userGateCalls++;
      return { eligibility: { eligible: true, blockers: [], canDispatchToMt5Allowed: true, reason: "PER_USER_ELIGIBLE" }, evidence: { bridgeBlockers: [] } };
    },
  },
});
const realVerify = await import("../demoVerificationGate.js");
mock.module("../demoVerificationGate.js", {
  namedExports: { ...realVerify, runDemoVerificationGate: async () => ({ status: S.verified ? "VERIFIED_DEMO" : "NOT_VERIFIED" }) },
});
const realArm = await import("../demoArmingService.js");
mock.module("../demoArmingService.js", {
  namedExports: { ...realArm, isArmedForDemo: async () => S.armed },
});
mock.module("../../../routes/mt5.js", {
  namedExports: { getDuplicateEaProbe: () => S.dup },
});

const { db, mt5ConnectionTable, sharedMasterAccountsTable, sharedTradeAttributionTable } = await import("@workspace/db");
const { eq, inArray } = await import("drizzle-orm");
const R = await import("../masterBridgeRouting.js");

const U = 870_000_000 + (process.pid % 100_000);
const conns: number[] = [];
const masters: number[] = [];
async function masterConn(o: Partial<typeof mt5ConnectionTable.$inferInsert> = {}) {
  const [c] = await db.insert(mt5ConnectionTable).values({
    status: "connected", lastHeartbeat: new Date(), accountType: "demo", eaVersion: "9.99",
    accountNumber: "70012345", capabilities: { eaInputs: { readOnlyMode: false, enableDemoExecution: true } }, ...o,
  } as typeof mt5ConnectionTable.$inferInsert).returning({ id: mt5ConnectionTable.id });
  conns.push(c!.id);
  return c!.id;
}
const masterRouting = (connectionId: number | null, ok = true, blockReason: string | null = null): Routing => ({
  ok, effectiveRoutingMode: "SHARED_MASTER_MT5", connectionId, sharedMasterAccountId: 11, virtualAccountId: 22,
  blockReason, notes: ["qa"],
});

beforeEach(() => {
  S.verified = true; S.armed = true; S.dup = { suspected: false, reason: null }; S.userGateCalls = 0;
});
after(async () => {
  if (conns.length) await db.delete(mt5ConnectionTable).where(inArray(mt5ConnectionTable.id, conns));
  if (masters.length) {
    await db.delete(sharedTradeAttributionTable).where(inArray(sharedTradeAttributionTable.sharedMasterAccountId, masters));
    await db.delete(sharedMasterAccountsTable).where(inArray(sharedMasterAccountsTable.id, masters));
  }
});

const gate = () => R.evaluateRoutedDemoDispatchGate({ userId: U, userConfirmed: true, duplicateClear: true });

test("user-owned routing delegates to the per-user gate and carries the routing block reason", async () => {
  S.routing = { ok: false, effectiveRoutingMode: "USER_OWNED_MT5", blockReason: "OVERRIDE_PINNED", notes: ["n"] };
  const r = await gate();
  assert.equal(S.userGateCalls, 1);
  assert.equal(r.routing.routedViaMaster, false);
  assert.equal(r.routing.routingBlockReason, "OVERRIDE_PINNED");
  assert.deepEqual(r.routing.routingNotes, ["n"]);
});

test("shared master not configured: refused, with the user's own armed/verified state still reported", async () => {
  S.routing = masterRouting(null, false, "SHARED_DEMO_MASTER_INACTIVE");
  S.armed = false;
  const r = await gate();
  assert.equal(r.eligibility.eligible, false);
  assert.equal(r.routing.routingBlockReason, "SHARED_DEMO_MASTER_INACTIVE");
  assert.deepEqual(r.evidence.bridgeBlockers, ["SHARED_DEMO_MASTER_INACTIVE"]);
  assert.equal(r.evidence.armed, false);
  assert.equal(r.evidence.executionModeReported, "MT5_DEMO_READ_ONLY");
  assert.ok(r.eligibility.blockers.includes("NO_BRIDGE_CONNECTION"));

  S.routing = masterRouting(null, true, null);
  assert.equal((await gate()).routing.routingBlockReason, "SHARED_DEMO_MASTER_NOT_CONFIGURED");
});

test("a healthy master bridge with a verified, armed user is eligible", async () => {
  S.routing = masterRouting(await masterConn());
  const r = await gate();
  assert.equal(r.eligibility.eligible, true, r.eligibility.blockers.join(","));
  assert.deepEqual(r.evidence.bridgeBlockers, []);
  assert.equal(r.evidence.accountLogin, "70012345");
  assert.equal(r.routing.routedViaMaster, true);
  assert.equal(r.routing.sharedMasterAccountId, 11);
  assert.equal(r.routing.virtualAccountId, 22);
  assert.equal(r.routing.routingBlockReason, null);
});

test("master readiness blockers: stale heartbeat, live account, old EA, read-only inputs", async () => {
  S.routing = masterRouting(await masterConn({
    lastHeartbeat: new Date(Date.now() - 3600_000), accountType: "real", eaVersion: "1.0",
    capabilities: { eaInputs: { readOnlyMode: true, enableDemoExecution: false } },
  }));
  const r = await gate();
  assert.equal(r.eligibility.eligible, false);
  const b = r.evidence.bridgeBlockers.join(",");
  assert.match(b, /MASTER_HEARTBEAT_STALE\(\d+s\)/);
  assert.match(b, /MASTER_ACCOUNT_TYPE_NOT_DEMO\(real\)/);
  assert.match(b, /MASTER_EA_VERSION_TOO_OLD\(1\.0\)/);
  assert.match(b, /MASTER_EA_READ_ONLY_MODE_TRUE/);
  assert.match(b, /MASTER_EA_DEMO_EXECUTION_DISABLED/);
  assert.equal(r.evidence.readOnlyModeReported, true);
  assert.equal(r.evidence.enableDemoExecutionReported, false);

  S.routing = masterRouting(await masterConn({ lastHeartbeat: null, capabilities: null }));
  const r2 = await gate();
  assert.ok(r2.evidence.bridgeBlockers.includes("MASTER_NO_HEARTBEAT"));
  assert.equal(r2.evidence.readOnlyModeReported, null);
});

test("a vanished master connection and an unverified, unarmed user both refuse", async () => {
  S.routing = masterRouting(2_000_000_000);
  const gone = await gate();
  assert.ok(gone.evidence.bridgeBlockers.includes("MASTER_BRIDGE_GONE"));
  assert.equal(gone.routing.masterConnectionId, null);
  assert.equal(gone.eligibility.eligible, false);

  S.routing = masterRouting(await masterConn());
  S.verified = false; S.armed = false;
  const r = await gate();
  assert.equal(r.eligibility.eligible, false);
  assert.ok(r.eligibility.blockers.includes("NOT_VERIFIED_DEMO"));
  assert.ok(r.eligibility.blockers.includes("WRONG_EXECUTION_MODE"));
});

test("master exposure cap: open + pending lots count; closed do not; no cap is unrestricted", async () => {
  const [m] = await db.insert(sharedMasterAccountsTable).values({ connectionId: 1, accountType: "demo", maxTotalExposureLots: 1.0 } as typeof sharedMasterAccountsTable.$inferInsert).returning();
  masters.push(m!.id);
  const att = (lotSize: number, status: string) => ({
    userId: U, virtualAccountId: 1, sharedMasterAccountId: m!.id, masterConnectionId: 1,
    symbol: "EURUSD", side: "BUY", lotSize, status,
  } as typeof sharedTradeAttributionTable.$inferInsert);
  await db.insert(sharedTradeAttributionTable).values([att(0.5, "open"), att(0.3, "pending"), att(5, "closed")]);
  const ok = await R.checkMasterExposure({ sharedMasterAccountId: m!.id, addingLot: 0.2 });
  assert.equal(ok.ok, true);
  assert.ok(Math.abs(ok.currentOpenLots - 0.8) < 1e-9);
  assert.equal(ok.cap, 1);
  const over = await R.checkMasterExposure({ sharedMasterAccountId: m!.id, addingLot: 0.21 });
  assert.deepEqual([over.ok, over.reason], [false, "MASTER_ACCOUNT_EXPOSURE_LIMIT_REACHED"]);

  await db.update(sharedMasterAccountsTable).set({ maxTotalExposureLots: 0 } as Partial<typeof sharedMasterAccountsTable.$inferInsert>).where(eq(sharedMasterAccountsTable.id, m!.id));
  assert.equal((await R.checkMasterExposure({ sharedMasterAccountId: m!.id, addingLot: 100 })).ok, true);
  const unknown = await R.checkMasterExposure({ sharedMasterAccountId: 2_000_000_000, addingLot: 1 });
  assert.deepEqual([unknown.ok, unknown.cap, unknown.currentOpenLots], [true, null, 0]);
});

test("the EA order comment carries user, command and source, stripped of unsafe characters", () => {
  assert.equal(R.buildArxOrderComment({ userId: 7, commandId: "dc_abc-1|x y", source: "scanner:v2" }), "ARX|user:7|cmd:dc_abc-1xy|src:scannerv2");
  const long = R.buildArxOrderComment({ userId: 1, commandId: "a".repeat(50), source: "s" });
  assert.equal(long, `ARX|user:1|cmd:${"a".repeat(32)}|src:s`);
});
