// Demo command consumer: the last gate before a demo order reaches the EA.
// Routing gate, duplicate scan and the pre-trade Risk Governor are stubbed;
// the state machine, the chokepoint, the SENT_TO_MT5_DEMO compare-and-set,
// the master attribution transaction and the security audit trail run on
// Postgres.
//
// Run: pnpm run test:demo-command-consumer

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, after } from "node:test";
import assert from "node:assert/strict";

type Gate = {
  eligibility: { eligible: boolean; blockers: string[] };
  evidence: Record<string, unknown>;
  routing: Record<string, unknown>;
};
const healthyGate = (bridgeConnectionId: number): Gate => ({
  eligibility: { eligible: true, blockers: [] },
  evidence: {
    bridgeConnectionId, heartbeatFresh: true, userOwnsBridge: true, verifiedDemo: true,
    accountTypeExplicitDemo: true, eaVersionAtLeast: true, reportedEaVersion: "1.40",
    heartbeatAgeSeconds: 3, armed: true, accountTypeReported: "demo",
  },
  routing: { routedViaMaster: false, sharedMasterAccountId: null, virtualAccountId: null, masterConnectionId: null },
});
const S = {
  gate: healthyGate(1),
  dup: { isDuplicate: false, matchedCommandIds: [] as string[], matchCount: 0, windowSeconds: 30, fingerprint: "f" },
  risk: { allowed: true, blockedBy: [] as string[], primaryReason: null as string | null, auditEventId: 1 },
  riskCalls: [] as Array<{ input: Record<string, unknown>; ctx: Record<string, unknown> }>,
  onRisk: null as null | (() => Promise<void>),
};

const realRouting = await import("../masterBridgeRouting.js");
mock.module("../masterBridgeRouting.js", {
  namedExports: { ...realRouting, evaluateRoutedDemoDispatchGate: async () => S.gate },
});
const realDup = await import("../demoDispatchDuplicate.js");
mock.module("../demoDispatchDuplicate.js", {
  namedExports: { ...realDup, findRecentDuplicate: async () => S.dup },
});
const realRisk = await import("../../riskGovernor/enforce.js");
mock.module("../../riskGovernor/enforce.js", {
  namedExports: {
    ...realRisk,
    enforcePreTradeRisk: async (input: Record<string, unknown>, ctx: Record<string, unknown>) => {
      S.riskCalls.push({ input, ctx });
      if (S.onRisk) await S.onRisk();
      return S.risk;
    },
  },
});

const { db, usersTable, mt5DemoCommandsTable, sharedTradeAttributionTable, securityEventsTable, livePositionsTable } = await import("@workspace/db");
const { eq, inArray, sql } = await import("drizzle-orm");
const C = await import("../demoCommandConsumer.js");

const TAG = `qa-dcc-${process.pid}-${Date.now()}`;
const EMAILS = [`${TAG}-a@example.test`, `${TAG}-b@example.test`];
let U = 0; let OTHER = 0; let seq = 0;

async function ids() {
  return (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((r) => r.id);
}
async function cleanup() {
  const u = await ids();
  if (!u.length) return;
  await db.delete(sharedTradeAttributionTable).where(inArray(sharedTradeAttributionTable.userId, u));
  await db.delete(securityEventsTable).where(inArray(securityEventsTable.actorUserId, u));
  await db.delete(livePositionsTable).where(inArray(livePositionsTable.userId, u));
  await db.delete(mt5DemoCommandsTable).where(inArray(mt5DemoCommandsTable.userId, u));
  await db.delete(usersTable).where(inArray(usersTable.id, u));
}
await cleanup();
const created = await db.insert(usersTable)
  .values(EMAILS.map((email) => ({ email, name: email, role: "USER", isSystemUser: true })))
  .returning({ id: usersTable.id });
[U, OTHER] = created.map((r) => r.id) as [number, number];
after(cleanup);

beforeEach(() => {
  S.gate = healthyGate(42);
  S.dup = { isDuplicate: false, matchedCommandIds: [], matchCount: 0, windowSeconds: 30, fingerprint: "f" };
  S.risk = { allowed: true, blockedBy: [], primaryReason: null, auditEventId: 1 };
  S.riskCalls = [];
  S.onRisk = null;
});

async function cmd(o: Partial<typeof mt5DemoCommandsTable.$inferInsert> = {}) {
  const commandId = `${TAG}-c${++seq}`;
  const [r] = await db.insert(mt5DemoCommandsTable).values({
    commandId, userId: U, bridgeConnectionId: 7, commandType: "PLACE_MARKET_ORDER", status: "DEMO_APPROVED",
    payload: { symbol: "EURUSD", side: "buy", lotSize: 0.1, stopLoss: 1.09, takeProfit: 1.12, sourcePage: "trade_page", nonce: seq },
    safetyGateSnapshot: {}, confirmedAt: new Date(), ...o,
  } as typeof mt5DemoCommandsTable.$inferInsert).returning();
  return r!;
}
const consume = (commandId: string, userId = U) => C.consumeApprovedCommand({ userId, commandId, actorIp: "127.0.0.1" });
const row = async (commandId: string) => (await db.select().from(mt5DemoCommandsTable).where(eq(mt5DemoCommandsTable.commandId, commandId)))[0]!;
async function events(commandId: string) {
  const r = await db.select({ t: securityEventsTable.eventType }).from(securityEventsTable)
    .where(eq(securityEventsTable.route, `/internal/demoCommandConsumer/${commandId}`));
  return r.map((x) => x.t);
}

test("not found, and another trader cannot consume my command", async () => {
  assert.equal((await consume(`${TAG}-missing`)).reason, "COMMAND_NOT_FOUND");
  const c = await cmd();
  const r = await consume(c.commandId, OTHER);
  assert.deepEqual([r.ok, r.reason, r.stage], [false, "COMMAND_NOT_FOUND", "LOAD"]);
  assert.equal((await row(c.commandId)).status, "DEMO_APPROVED");
});

test("only DEMO_APPROVED is consumed; a refusal is audited", async () => {
  const c = await cmd({ status: "SENT_TO_MT5_DEMO" });
  const r = await consume(c.commandId);
  assert.deepEqual([r.reason, r.stage], ["WRONG_STATE:SENT_TO_MT5_DEMO", "STATE"]);
  assert.deepEqual(await events(c.commandId), ["DEMO_DISPATCH_REFUSED"]);
});

test("a duplicate is suppressed after the ATTEMPTED audit", async () => {
  const c = await cmd();
  S.dup = { ...S.dup, isDuplicate: true, matchedCommandIds: ["other-1"], matchCount: 1 };
  const r = await consume(c.commandId);
  assert.deepEqual([r.reason, r.stage, r.duplicateMatchedCommandIds], ["DUPLICATE_SUSPECTED", "DUPLICATE", ["other-1"]]);
  assert.deepEqual(await events(c.commandId), ["DEMO_DISPATCH_ATTEMPTED", "DEMO_DISPATCH_DUPLICATE_SUPPRESSED"]);
  assert.equal((await row(c.commandId)).status, "DEMO_APPROVED");
});

test("the routed per-user gate refuses with its blockers", async () => {
  const c = await cmd();
  S.gate.eligibility = { eligible: false, blockers: ["NOT_VERIFIED_DEMO", "HEARTBEAT_STALE"] };
  const r = await consume(c.commandId);
  assert.equal(r.reason, "PER_USER_GATE_FAILED:NOT_VERIFIED_DEMO,HEARTBEAT_STALE");
  assert.deepEqual(r.perUserBlockers, ["NOT_VERIFIED_DEMO", "HEARTBEAT_STALE"]);
  assert.equal(S.riskCalls.length, 0);
});

test("a pending order needs an EA that understands it", async () => {
  const c = await cmd({ commandType: "PLACE_PENDING_ORDER", payload: { symbol: "EURUSD", side: "BUY", lotSize: 0.1, price: 1.08, stopLoss: 1.07, n: 1 } });
  S.gate.evidence["reportedEaVersion"] = "1.26";
  const r = await consume(c.commandId);
  assert.match(r.reason, /^EA_VERSION_TOO_OLD_FOR_COMMAND:PLACE_PENDING_ORDER:1\.26</);
  assert.equal(r.stage, "PER_USER_GATE");
});

test("the Risk Governor sees the real intent, and a block never reaches the EA", async () => {
  const c = await cmd({ payload: { symbol: "GBPUSD", side: "sell", lotSize: "0.2", stopLoss: 1.3, takeProfit: "", sourcePage: "eleanor_chat", n: 2 } });
  S.risk = { allowed: false, blockedBy: ["DAILY_LOSS", "MAX_POSITIONS"], primaryReason: "DAILY_LOSS", auditEventId: 9 };
  const r = await consume(c.commandId);
  assert.deepEqual([r.reason, r.stage, r.riskBlockedBy], ["RISK_GATE_FAILED:DAILY_LOSS,MAX_POSITIONS", "RISK_GATE", ["DAILY_LOSS", "MAX_POSITIONS"]]);
  const call = S.riskCalls[0]!;
  assert.deepEqual(
    [call.input["venue"], call.input["origin"], call.input["action"], call.input["symbol"], call.input["side"], call.input["lots"], call.input["takeProfit"], call.input["entryPrice"]],
    ["DEMO", "eleanor", "OPEN", "GBPUSD", "SELL", 0.2, null, null],
  );
  assert.equal(call.ctx["connectionId"], 42);
  assert.equal(call.ctx["virtualAccountId"], null, "no virtual account outside master routing");
  assert.equal((await row(c.commandId)).status, "DEMO_APPROVED");

  S.risk = { allowed: false, blockedBy: [], primaryReason: null, auditEventId: 0 };
  const c2 = await cmd();
  assert.equal((await consume(c2.commandId)).reason, "RISK_GATE_FAILED:audit_unavailable");
});

test("MODIFY_SLTP is judged against the trader's own open position; automation origins are named", async () => {
  await db.insert(livePositionsTable).values({ userId: U, brokerPositionId: "9001", symbol: "EURUSD", direction: "BUY", lotSize: 0.1, entryPrice: 1.1, stopLoss: 1.095, status: "OPEN" } as typeof livePositionsTable.$inferInsert);
  await db.insert(livePositionsTable).values({ userId: OTHER, brokerPositionId: "9001", symbol: "EURUSD", direction: "BUY", lotSize: 0.1, entryPrice: 9.9, stopLoss: 9.0, status: "OPEN" } as typeof livePositionsTable.$inferInsert);
  const c = await cmd({ commandType: "MODIFY_SLTP", payload: { symbol: "EURUSD", ticket: 9001, stopLoss: 1.098, sourcePage: "position_guardian", n: 3 } });
  await consume(c.commandId);
  const call = S.riskCalls[0]!;
  assert.equal(call.input["action"], "MODIFY");
  assert.equal(call.input["origin"], "automation");
  const p = call.input["position"] as { entryPrice: number; stopLoss: number };
  assert.ok(Math.abs(p.entryPrice - 1.1) < 1e-6, "never another trader's same ticket");
  assert.ok(Math.abs(p.stopLoss - 1.095) < 1e-6);
});

test("the chokepoint refuses what the gate let slip: unconfirmed, stale heartbeat", async () => {
  const c = await cmd({ confirmedAt: null });
  const r = await consume(c.commandId);
  assert.equal(r.stage, "CHOKEPOINT");
  assert.match(r.reason, /USER_NOT_CONFIRMED/);
  const c2 = await cmd();
  S.gate.evidence["heartbeatFresh"] = false;
  const r2 = await consume(c2.commandId);
  assert.equal(r2.stage, "CHOKEPOINT");
  assert.match(r2.reason, /HEARTBEAT_STALE/);
  assert.equal((await row(c2.commandId)).status, "DEMO_APPROVED");
});

test("admitted: SENT_TO_MT5_DEMO, fingerprinted, rebound to the active bridge, audited", async () => {
  const c = await cmd({ bridgeConnectionId: 7 });
  const r = await consume(c.commandId);
  assert.deepEqual([r.ok, r.reason, r.canDispatchToMt5Allowed], [true, "SENT_TO_MT5_DEMO", true]);
  const f = await row(c.commandId);
  assert.equal(f.status, "SENT_TO_MT5_DEMO");
  assert.equal(f.bridgeConnectionId, 42, "rebound from the stale bridge 7 to the active 42");
  assert.equal(f.eaVersionAtDispatch, "1.40");
  assert.ok(f.sentAt);
  assert.equal(f.fingerprint, (await import("../demoDispatchDuplicate.js")).computeCommandFingerprint({ userId: U, commandType: c.commandType, payload: c.payload }));
  assert.deepEqual(await events(c.commandId), ["DEMO_DISPATCH_ATTEMPTED", "DEMO_DISPATCH_SENT"]);
  const [sent] = await db.select({ m: securityEventsTable.metadata }).from(securityEventsTable)
    .where(sql`${securityEventsTable.route} = ${`/internal/demoCommandConsumer/${c.commandId}`} and ${securityEventsTable.eventType} = 'DEMO_DISPATCH_SENT'`);
  assert.equal((sent!.m as Record<string, unknown>)["bridgeRebound"], true);

  const again = await consume(c.commandId);
  assert.equal(again.reason, "WRONG_STATE:SENT_TO_MT5_DEMO", "never dispatched twice");
});

test("cancel / sync commands add no risk and are admitted without a governor call", async () => {
  const c = await cmd({ commandType: "CANCEL_PENDING_ORDER", payload: { ticket: 1, n: 4 } });
  const r = await consume(c.commandId);
  assert.equal(r.ok, true, r.reason);
  assert.equal(S.riskCalls.length, 0);
});

test("master routing: attribution written in the same transaction and linked", async () => {
  const c = await cmd();
  S.gate.routing = { routedViaMaster: true, sharedMasterAccountId: 5, virtualAccountId: 6, masterConnectionId: 42 };
  const r = await consume(c.commandId);
  assert.equal(r.ok, true, r.reason);
  assert.equal(S.riskCalls[0]!.ctx["virtualAccountId"], 6);
  const f = await row(c.commandId);
  assert.ok(f.sharedAttributionId);
  const [a] = await db.select().from(sharedTradeAttributionTable).where(eq(sharedTradeAttributionTable.id, f.sharedAttributionId!));
  assert.deepEqual([a!.userId, a!.tradeCommandId, a!.side, a!.lotSize, a!.stopLoss, a!.status], [U, f.id, "BUY", 0.1, 1.09, "pending"]);
});

test("an attribution failure rolls the dispatch back: the command stays approved, nothing half-written", async () => {
  const c = await cmd();
  S.gate.routing = { routedViaMaster: true, sharedMasterAccountId: 5, virtualAccountId: 6, masterConnectionId: 42 };
  const fn = `qa_dcc_fail_${process.pid}`;
  await db.execute(sql.raw(`create or replace function ${fn}() returns trigger language plpgsql as $$ begin raise exception 'QA_ATTRIBUTION_DOWN'; end $$;`));
  await db.execute(sql.raw(`create trigger ${fn} before insert on shared_trade_attribution for each row execute function ${fn}()`));
  try {
    const r = await consume(c.commandId);
    assert.deepEqual([r.ok, r.reason, r.stage], [false, "DUPLICATE_SUPPRESSED_DB_UNIQUE", "DISPATCH"]);
  } finally {
    await db.execute(sql.raw(`drop trigger if exists ${fn} on shared_trade_attribution`));
    await db.execute(sql.raw(`drop function if exists ${fn}()`));
  }
  const f = await row(c.commandId);
  assert.equal(f.status, "DEMO_APPROVED");
  assert.equal(f.sharedAttributionId, null);
  assert.ok((await events(c.commandId)).includes("DEMO_DISPATCH_DB_REJECTED"));
});

test("a concurrent state change between gate and write loses the race cleanly", async () => {
  const c = await cmd();
  S.onRisk = async () => {
    await db.update(mt5DemoCommandsTable).set({ status: "DEMO_CANCELLED" }).where(eq(mt5DemoCommandsTable.id, c.id));
  };
  const r = await consume(c.commandId);
  assert.deepEqual([r.ok, r.reason], [false, "RACE_LOST"]);
  assert.equal((await row(c.commandId)).status, "DEMO_CANCELLED");
  assert.ok((await events(c.commandId)).includes("DEMO_DISPATCH_RACE_LOST"));
});

test("demoIntentOrigin", () => {
  assert.equal(C.demoIntentOrigin("Eleanor_panel"), "eleanor");
  assert.equal(C.demoIntentOrigin("assistant"), "eleanor");
  for (const s of ["self_trade", "mission_runner", "autopilot", "automation", "POSITION_GUARDIAN"]) assert.equal(C.demoIntentOrigin(s), "automation");
  assert.equal(C.demoIntentOrigin("trade_page"), "manual");
  assert.equal(C.demoIntentOrigin(undefined), "manual");
});
