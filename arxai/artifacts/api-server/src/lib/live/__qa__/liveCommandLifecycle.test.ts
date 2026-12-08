// Live command lifecycle on a real database: draft preflight (every refusal in
// order), draft → confirm → cancel, dispatch's first walls (missing command,
// wrong state, tampered payload), the TTL sweep, ownership scoping, and the
// per-user settings clamps. Nothing reaches a broker: no command is sent, and
// the only dispatch attempts stop at or before command integrity.
//
// The master pool, the activation resolver, data sufficiency, symbol
// tradability and the live quote are stubbed (they read bridge snapshots and
// feeds); arming, settings, access rows, broker specs, commands and the audit
// trail are real rows.
//
// Run: pnpm --filter @workspace/api-server run test:live-command-lifecycle

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray, sql } from "drizzle-orm";

const S = {
  activation: { passed: true, reason: "OK", detail: null as string | null, state: { blockingReason: null as string | null, blockingReasonCode: null as string | null } } as Record<string, unknown>,
  recompute: { ok: true, pool: {} as Record<string, unknown>, reason: null as string | null } as Record<string, unknown>,
  view: {} as Record<string, unknown>,
  suff: { shouldBlock: false, humanReason: "" } as Record<string, unknown>,
  trad: { assetClass: "forex", dataProvider: "mt5" } as Record<string, unknown>,
  quote: { bid: 1.1, ask: 1.1002, price: 1.1001 } as Record<string, unknown> | Error,
  feed: null as Record<string, unknown> | null,
  pilot: { decision: "PASS", primaryReason: null, blockReasons: [], evaluatedAt: new Date().toISOString() } as Record<string, unknown>,
};
const okPool = () => ({ id: 1, sharedLivePaused: false, pausedReason: null, snapshotStatus: "FRESH", isOverAllocated: false, mt5Balance: 10_000, mt5Equity: 10_000 });
const okView = () => ({ hasAllocation: true, assignedAllocation: 1000, availableAllocation: 1000, reservedRisk: 0, openFloatingLoss: 0 });
function resetStubs(): void {
  S.activation = { passed: true, reason: "OK", detail: null, state: { blockingReason: null, blockingReasonCode: null } };
  S.recompute = { ok: true, pool: okPool(), reason: null };
  S.view = okView();
  S.suff = { shouldBlock: false, humanReason: "" };
  S.trad = { assetClass: "forex", dataProvider: "mt5" };
  S.quote = { bid: 1.1, ask: 1.1002, price: 1.1001 };
  S.pilot = { decision: "PASS", primaryReason: null, blockReasons: [], evaluatedAt: new Date().toISOString() };
  S.feed = null;
}
resetStubs();

const realFeed = await import("../../data/brokerConfirmedFeed.js");
mock.module("../../data/brokerConfirmedFeed.js", {
  namedExports: {
    ...realFeed,
    resolveBrokerConfirmedFeed: async (symbol: string, tf?: string) => S.feed ?? realFeed.resolveBrokerConfirmedFeed(symbol, tf),
  },
});
const realPilot = await import("../operatorFundedPilotGate.js");
mock.module("../operatorFundedPilotGate.js", {
  namedExports: { ...realPilot, evaluateOperatorFundedPilotGate: async () => S.pilot },
});
const realActivation = await import("../approvedTraderLiveState.js");
mock.module("../approvedTraderLiveState.js", {
  namedExports: { ...realActivation, evaluateLiveExecutionActivationGate: async () => S.activation },
});
const realPool = await import("../masterBridgePool.js");
mock.module("../masterBridgePool.js", {
  namedExports: {
    ...realPool,
    recomputeMasterPool: async () => S.recompute,
    getUserAllocationView: async () => S.view,
    resolveActiveMasterConnectionId: async () => null,
  },
});
const realSuff = await import("../entryDataSufficiency.js");
mock.module("../entryDataSufficiency.js", {
  namedExports: { ...realSuff, evaluateEntryDataSufficiency: async () => S.suff },
});
const realTrad = await import("../../data/symbolTradability.js");
mock.module("../../data/symbolTradability.js", {
  namedExports: { ...realTrad, getSymbolTradability: async (symbol: string) => ({ symbol, ...S.trad }) },
});
const realProvider = await import("../../assistant/marketProvider.js");
mock.module("../../assistant/marketProvider.js", {
  namedExports: {
    ...realProvider,
    getMarketProvider: () => ({
      getLiveQuote: async () => { if (S.quote instanceof Error) throw S.quote; return S.quote; },
    }),
  },
});

const {
  db, usersTable, arxLiveCommandsTable, arxLiveArmingTable, arxLiveUserSettingsTable, liveTradingAuditTable,
  userSlotAllocationTable, userMasterLiveAccessTable, arxSymbolSpecsTable, mt5CommandsTable,
  globalTradingSettingsTable, riskLocksTable,
} = await import("@workspace/db");
const { ARX_FOCUS_MARKETS } = await import("@workspace/domain/market");
const { ARX_LIVE_DEFAULT_ALLOWED_SYMBOLS } = await import("../liveArming.js");
const P = await import("../liveCommandPipeline.js");
const { withCompetingWrite } = await import("./competingWrite.js");
type DraftInput = Parameters<typeof P.createLiveDraft>[0];

const TAG = `qa-live-lifecycle-${process.pid}-${Date.now()}`;
const EMAILS = [`${TAG}-a@example.test`, `${TAG}-b@example.test`];
let U = 0, OTHER = 0;

async function userIds(): Promise<number[]> {
  return (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((r) => r.id);
}
async function cleanup(): Promise<void> {
  const ids = await userIds();
  if (!ids.length) return;
  const cmds = await db.select({ commandId: arxLiveCommandsTable.commandId })
    .from(arxLiveCommandsTable).where(inArray(arxLiveCommandsTable.userId, ids));
  if (cmds.length) {
    // execution_events is append-only (vault guard): the TTL evidence rows stay.
    await db.delete(mt5CommandsTable).where(inArray(sql`${mt5CommandsTable.payload} ->> 'liveCommandId'`, cmds.map((c) => c.commandId)));
    await db.delete(arxLiveCommandsTable).where(inArray(arxLiveCommandsTable.userId, ids));
  }
  await db.delete(liveTradingAuditTable).where(inArray(sql`(${liveTradingAuditTable.metadata} ->> 'userId')::int`, ids));
  await db.delete(arxSymbolSpecsTable).where(inArray(arxSymbolSpecsTable.userId, ids));
  await db.delete(riskLocksTable).where(inArray(riskLocksTable.userId, ids));
  await db.delete(userMasterLiveAccessTable).where(inArray(userMasterLiveAccessTable.userId, ids));
  await db.delete(userSlotAllocationTable).where(inArray(userSlotAllocationTable.userId, ids));
  await db.delete(arxLiveUserSettingsTable).where(inArray(arxLiveUserSettingsTable.userId, ids));
  await db.delete(arxLiveArmingTable).where(inArray(arxLiveArmingTable.userId, ids));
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
beforeEach(resetStubs);

const draft = (o: Partial<DraftInput> = {}): DraftInput => ({
  userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", symbol: "EURUSD", side: "BUY", orderType: "MARKET_BUY",
  requestedVolume: 0.05, stopLoss: 1.09, takeProfit: 1.12, ...o,
} as DraftInput);
async function refusal(o: Partial<DraftInput> = {}): Promise<string> {
  const r = await P.createLiveDraft(draft(o));
  assert.equal(r.ok, false, `expected a refusal, got a draft for ${JSON.stringify(o)}`);
  return (r as { reason: string }).reason;
}
async function arm(o: Partial<typeof arxLiveArmingTable.$inferInsert> = {}): Promise<void> {
  await db.delete(arxLiveArmingTable).where(eq(arxLiveArmingTable.userId, U));
  await db.insert(arxLiveArmingTable).values({ userId: U, isArmed: true, maxLotConfirmed: 0.5, accountNumberConfirmed: "70012345", ...o });
}

test("preflight: shape, arming, kill switch and activation are checked first", async () => {
  assert.equal(await refusal({ commandType: "PLACE_SOMETHING" as DraftInput["commandType"] }), "INVALID_COMMAND_TYPE");
  assert.equal(await refusal({ side: "HOLD" as DraftInput["side"] }), "INVALID_SIDE");
  assert.equal(await refusal(), "USER_NOT_ARMED_FOR_LIVE", "no arming row");
  await arm({ isArmed: false });
  assert.equal(await refusal(), "USER_NOT_ARMED_FOR_LIVE");
  await arm({ killSwitchEngaged: true });
  assert.equal(await refusal(), "KILL_SWITCH_ENGAGED");
  await arm();
  S.activation = { passed: false, reason: "FULL_LIVE_ACTIVATION_MISSING", detail: "generic", state: { blockingReason: "Activation is not complete.", blockingReasonCode: "ACTIVATION_MISSING" } };
  const r = await P.createLiveDraft(draft()) as { ok: false; reason: string; detail?: string; blockingReasonCode?: string };
  assert.deepEqual([r.reason, r.detail, r.blockingReasonCode], ["LIVE_BLOCKED:FULL_LIVE_ACTIVATION_MISSING", "Activation is not complete.", "ACTIVATION_MISSING"]);
  const [refusedAudit] = await db.select().from(liveTradingAuditTable)
    .where(and(eq(liveTradingAuditTable.eventType, "LIVE_DRAFT_REFUSED"), sql`(${liveTradingAuditTable.metadata} ->> 'userId')::int = ${U}`,
      sql`${liveTradingAuditTable.metadata} ->> 'reason' = 'LIVE_BLOCKED:FULL_LIVE_ACTIVATION_MISSING'`));
  assert.ok(refusedAudit, "a refusal is audited");
});

test("preflight: the shared master pool must be pinned, fresh, unpaused and not over-allocated", async () => {
  await arm();
  S.recompute = { ok: false, pool: null, reason: "MASTER_BRIDGE_NOT_PINNED" };
  assert.equal(await refusal(), "LIVE_BLOCKED:MASTER_BRIDGE_NOT_PINNED");
  S.recompute = { ok: false, pool: null, reason: "ANYTHING_ELSE" };
  assert.equal(await refusal(), "LIVE_BLOCKED:MASTER_SNAPSHOT_MISSING");
  S.recompute = { ok: true, pool: okPool() };

  await db.insert(userSlotAllocationTable).values({ userId: U, tradingFrozen: true, freezeReason: "QA freeze" });
  const frozen = await P.createLiveDraft(draft()) as { reason: string; detail: string };
  assert.deepEqual([frozen.reason, frozen.detail], ["LIVE_BLOCKED:ALLOCATION_FROZEN", "QA freeze"]);
  await db.update(userSlotAllocationTable).set({ tradingFrozen: false, allocationStatus: "frozen", freezeReason: null }).where(eq(userSlotAllocationTable.userId, U));
  assert.equal(await refusal(), "LIVE_BLOCKED:ALLOCATION_FROZEN");
  await db.delete(userSlotAllocationTable).where(eq(userSlotAllocationTable.userId, U));

  const cases: Array<[Record<string, unknown>, string]> = [
    [{ sharedLivePaused: true, pausedReason: "reconciling" }, "LIVE_BLOCKED:SHARED_LIVE_PAUSED"],
    [{ snapshotStatus: "MISSING" }, "LIVE_BLOCKED:MASTER_SNAPSHOT_MISSING"],
    [{ snapshotStatus: "STALE" }, "LIVE_BLOCKED:MASTER_SNAPSHOT_STALE"],
    [{ isOverAllocated: true }, "LIVE_BLOCKED:POOL_OVER_ALLOCATED"],
  ];
  for (const [patch, want] of cases) {
    S.recompute = { ok: true, pool: { ...okPool(), ...patch } };
    assert.equal(await refusal(), want, JSON.stringify(patch));
  }
});

test("preflight: the user's own allocation and lot caps", async () => {
  await arm({ maxLotConfirmed: 0.03 });
  S.view = { ...okView(), hasAllocation: false, assignedAllocation: 0, availableAllocation: 0 };
  assert.equal(await refusal(), "LIVE_BLOCKED:USER_ALLOCATION_NOT_ASSIGNED");
  S.view = { ...okView(), availableAllocation: 0 };
  assert.equal(await refusal(), "LIVE_BLOCKED:USER_ALLOCATION_EXHAUSTED");
  S.view = { ...okView(), availableAllocation: 40 };
  const proxy = await P.createLiveDraft(draft()) as { reason: string; detail: string };
  assert.equal(proxy.reason, "LIVE_BLOCKED:USER_ALLOCATION_EXHAUSTED");
  assert.match(proxy.detail, /estimated margin 50\.00 exceeds your available allocation 40\.00/);
  S.view = { ...okView(), assignedAllocation: 20_000, availableAllocation: 20_000 };
  assert.equal(await refusal(), "LIVE_BLOCKED:ALLOCATION_EXCEEDS_MASTER_AVAILABLE");
  S.view = okView();
  assert.equal(await refusal(), "VOLUME_EXCEEDS_USER_MAX_LOT", "0.05 > armed max 0.03");
});

test("preflight: market universe, data sufficiency, synthetic floor, per-market lot and allowlist", async () => {
  await arm();
  assert.equal(await refusal({ symbol: "ZZZQQQ" }), "SYMBOL_NOT_IN_ARX_FOCUS");
  S.suff = { shouldBlock: true, humanReason: "Not enough candles." };
  const thin = await P.createLiveDraft(draft()) as { reason: string; detail: string };
  assert.deepEqual([thin.reason, thin.detail], ["INSUFFICIENT_DATA_FOR_ENTRY", "Not enough candles."]);
  S.suff = { shouldBlock: false, humanReason: "" };

  S.trad = { assetClass: "synthetic", dataProvider: "deriv" };
  const synth = await P.createLiveDraft(draft({ symbol: "V75" })) as { reason: string; detail: string };
  assert.equal(synth.reason, "SYMBOL_NOT_LIVE_TRADABLE");
  assert.match(synth.detail, /data-only market \(deriv\)/);
  S.trad = { assetClass: "forex", dataProvider: "mt5" };

  assert.equal(await refusal({ requestedVolume: 0.2 }), "VOLUME_EXCEEDS_MARKET_MAX_LOT", "EURUSD default max 0.10");
  const outside = ARX_FOCUS_MARKETS.find((m) => m.category.startsWith("forex") && !ARX_LIVE_DEFAULT_ALLOWED_SYMBOLS.includes(m.canonicalSymbol));
  assert.ok(outside, "an approved forex market outside the default live allowlist");
  assert.equal(await refusal({ symbol: outside!.canonicalSymbol }), "SYMBOL_NOT_ALLOWED");
});

test("preflight: stop loss, take profit, risk template, stop sanity and broker rules", async () => {
  await arm();
  assert.equal(await refusal({ stopLoss: null }), "MISSING_STOP_LOSS");
  assert.equal(await refusal({ stopLoss: null, takeProfit: null, allowNoStopLossThisDraft: true } as Partial<DraftInput>), "MISSING_TAKE_PROFIT",
    "the server-side override skips the stop rule only");
  assert.equal(await refusal({ takeProfit: 0 }), "MISSING_TAKE_PROFIT", "no access row: take profit required");
  await db.insert(userMasterLiveAccessTable).values({ userId: U, approvedForMasterLive: true, requireTakeProfit: false });
  assert.equal(await refusal({ takeProfit: null }), "MISSING_RISK_TEMPLATE", "approved for master live without a risk template");
  await db.delete(userMasterLiveAccessTable).where(eq(userMasterLiveAccessTable.userId, U));

  const wrongBuy = await P.createLiveDraft(draft({ stopLoss: 1.2 })) as { reason: string; detail: string };
  assert.equal(wrongBuy.reason, "STOP_LOSS_WRONG_SIDE");
  assert.match(wrongBuy.detail, /must be below current price 1\.10020/);
  assert.equal(await refusal({ side: "SELL", orderType: "MARKET_SELL", stopLoss: 1.05, takeProfit: 1.0 }), "STOP_LOSS_WRONG_SIDE");
  assert.equal(await refusal({ stopLoss: 0.3 }), "STOP_LOSS_UNREASONABLE");

  await db.insert(arxSymbolSpecsTable).values({
    userId: U, symbol: "EURUSD", brokerSymbol: "EURUSD", tradeAllowed: true, visible: true, tradeMode: "FULL", marketOpen: true,
    digits: 5, point: 0.00001, minVolume: 0.01, maxVolume: 1, volumeStep: 0.01, stopsLevelPoints: 0, freezeLevelPoints: 0,
    contractSize: 100_000, tickSize: 0.00001, tickValue: 1, lastSeenAt: new Date(),
  });
  assert.equal(await refusal({ requestedVolume: 0.015 }), "BROKER_RULE_VOLUME_OFF_STEP");
});

let approvedId = "";
test("a clean draft is stored awaiting confirmation, signed, with the client override scrubbed", async () => {
  await arm();
  S.quote = new Error("quote feed down"); // sanity check is skipped, never a refusal
  const r = await P.createLiveDraft(draft({
    referencePrice: 1.1001, sourcePage: "QA",
    payload: { note: "qa", allowNoStopLossThisDraft: true, referencePrice: 99 },
  }));
  assert.equal(r.ok, true, JSON.stringify(r));
  const cmd = (r as { command: typeof arxLiveCommandsTable.$inferSelect }).command;
  assert.match(cmd.commandId, /^lvcmd_/);
  assert.deepEqual([cmd.status, cmd.accountNumber, cmd.sourcePage, cmd.integrityStatus], ["LIVE_CONFIRMATION_REQUIRED", "70012345", "QA", "ACTIVE"]);
  const payload = cmd.payload as Record<string, unknown>;
  assert.equal(payload.allowNoStopLossThisDraft, undefined, "a client cannot smuggle the no-stop override");
  assert.equal(payload.referencePrice, 1.1001, "reference price only from the server argument");
  assert.ok(cmd.payloadHash && cmd.integrityHash);

  assert.deepEqual(await P.confirmLiveCommand({ userId: U, commandId: "lvcmd_missing" }), { ok: false, reason: "COMMAND_NOT_FOUND" });
  assert.deepEqual(await P.confirmLiveCommand({ userId: OTHER, commandId: cmd.commandId }), { ok: false, reason: "COMMAND_NOT_FOUND" }, "another user's command");
  const ok = await P.confirmLiveCommand({ userId: U, commandId: cmd.commandId });
  assert.equal(ok.ok, true);
  assert.equal((ok as { command: { status: string } }).command.status, "LIVE_APPROVED");
  const again = await P.confirmLiveCommand({ userId: U, commandId: cmd.commandId });
  assert.deepEqual(again, { ok: false, reason: "BAD_STATE", currentStatus: "LIVE_APPROVED" });
  approvedId = cmd.commandId;

  assert.equal((await P.getMyLiveCommand(OTHER, cmd.commandId)), null);
  assert.equal((await P.getMyLiveCommand(U, cmd.commandId))!.commandId, cmd.commandId);
  assert.equal((await P.listMyLiveCommands({ userId: OTHER })).length, 0);
  assert.equal((await P.listMyLiveCommands({ userId: U, limit: 0 })).length, 1, "limit is clamped to at least 1");
});

test("dispatch: unknown and unapproved commands are refused; a tampered payload is blocked before any gate", async () => {
  assert.deepEqual(await P.dispatchLiveCommand({ userId: U, commandId: "lvcmd_missing" }), { ok: false, reason: "COMMAND_NOT_FOUND" });
  const pending = await P.createLiveDraft(draft());
  assert.equal(pending.ok, true);
  const pendingId = (pending as { command: { commandId: string } }).command.commandId;
  const early = await P.dispatchLiveCommand({ userId: U, commandId: pendingId });
  assert.deepEqual([early.ok, early.reason], [false, "BAD_STATE"]);

  await db.update(arxLiveCommandsTable).set({ requestedVolume: 0.09 }).where(eq(arxLiveCommandsTable.commandId, approvedId));
  const tampered = await P.dispatchLiveCommand({ userId: U, commandId: approvedId });
  assert.equal(tampered.ok, false);
  const [row] = await db.select().from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, approvedId));
  assert.equal(row!.status, "LIVE_BLOCKED");
  assert.equal(row!.integrityStatus, "TAMPERED");
  assert.equal((row!.dispatchGateSnapshot as { phase: string }).phase, "COMMAND_INTEGRITY");
  assert.equal(row!.sentToMt5At, null, "never sent");

  const cancel = await P.cancelLiveCommand({ userId: U, commandId: pendingId, reason: "qa changed mind" });
  assert.equal(cancel.ok, true);
  assert.equal((cancel as { command: { status: string; rejectionReason: string } }).command.status, "LIVE_CANCELLED");
  assert.deepEqual(await P.cancelLiveCommand({ userId: U, commandId: pendingId, reason: "again" }), { ok: false, reason: "BAD_STATE", currentStatus: "LIVE_CANCELLED" });
  assert.deepEqual(await P.cancelLiveCommand({ userId: OTHER, commandId: pendingId, reason: "x" }), { ok: false, reason: "COMMAND_NOT_FOUND" });
});

test("TTL sweep: never picked up → expired; picked up or served → unknown with the reservation held; fresh rows untouched", async () => {
  const past = new Date(Date.now() - 60_000);
  const base = { userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", status: "SENT_TO_MT5_LIVE", symbol: "EURUSD", side: "BUY", orderType: "MARKET_BUY", requestedVolume: 0.01, sentToMt5At: past, ttlSeconds: 30 };
  const ids = { never: `${TAG}-never`, picked: `${TAG}-picked`, served: `${TAG}-served`, fresh: `${TAG}-fresh`, other: `${TAG}-other` };
  await db.insert(arxLiveCommandsTable).values([
    { ...base, commandId: ids.never, expiresAt: past },
    { ...base, commandId: ids.picked, expiresAt: past, pickedByEaAt: past },
    { ...base, commandId: ids.served, expiresAt: past },
    { ...base, commandId: ids.fresh, expiresAt: new Date(Date.now() + 60_000) },
    { ...base, userId: OTHER, commandId: ids.other, expiresAt: past },
  ]);
  await db.insert(mt5CommandsTable).values({ action: "OPEN", status: "delivered", payload: { liveCommandId: ids.served } });

  const r = await P.sweepExpiredLiveCommands({ userId: U });
  assert.deepEqual(r.commandIds, [ids.never]);
  assert.deepEqual(r.unknownCommandIds.sort(), [ids.picked, ids.served].sort());
  const status = async (id: string) => (await db.select({ s: arxLiveCommandsTable.status, why: arxLiveCommandsTable.rejectionReason })
    .from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, id)))[0]!;
  assert.deepEqual(await status(ids.never), { s: "LIVE_EXPIRED", why: "LIVE_COMMAND_TTL_EXPIRED" });
  assert.equal((await status(ids.picked)).s, "LIVE_UNKNOWN");
  assert.equal((await status(ids.fresh)).s, "SENT_TO_MT5_LIVE");
  assert.equal((await status(ids.other)).s, "SENT_TO_MT5_LIVE", "a user-scoped sweep leaves other users alone");
  const events = await db.execute(sql`select e.event_type from execution_events e join arx_live_commands c on c.id = e.command_id where c.command_id in (${ids.never}, ${ids.picked}) order by e.event_type`);
  assert.deepEqual((events.rows as Array<{ event_type: string }>).map((e) => e.event_type), ["TTL_EXPIRED", "UNKNOWN_ENTERED_TTL_NO_RESULT"]);
  assert.deepEqual(await P.sweepExpiredLiveCommands({ userId: U }), { expired: 0, commandIds: [], unknown: 0, unknownCommandIds: [] });
});

test("settings: created with defaults; every user value is clamped to the hard ceilings, never loosened", async () => {
  const fresh = await P.getOrCreateUserSettings(OTHER);
  assert.equal(fresh.requireStopLoss, true);
  assert.ok((fresh.allowedSymbols as string[]).includes("EURUSD"));
  const s = await P.updateUserSettings({
    userId: OTHER, weeklyDrawdownCeilingPct: 50, dailyLossLimitUsd: -5,
    maxLotPerMarket: { EURUSD: 5, XAUUSD: 0.01, UNKNOWN: 3 }, allowedSymbols: ["EURUSD", "DOGEUSD"],
    requireStopLoss: false, maxEntryDeviationBps: 1e9, maxSignalAgeMs: -1, maxClusterRiskUsd: null, maxClusterPositions: 2,
  });
  assert.equal(s.weeklyDrawdownCeilingPct, 10);
  assert.equal(s.dailyLossLimitUsd, 0);
  assert.deepEqual(s.maxLotPerMarket, { EURUSD: 0.1, XAUUSD: 0.01, UNKNOWN: 0.1 });
  assert.deepEqual(s.allowedSymbols, ["EURUSD"]);
  assert.equal(s.requireStopLoss, false);
  assert.ok(s.maxEntryDeviationBps! > 0 && s.maxEntryDeviationBps! < 1e9, "clamped to the hard ceiling");
  assert.equal(s.maxSignalAgeMs, null, "garbage clears the cap, never fabricates one");
  assert.equal(s.maxClusterRiskUsd, null);
  assert.equal(s.maxClusterPositions, 2);
  const untouched = await P.updateUserSettings({ userId: OTHER });
  assert.equal(untouched.maxClusterPositions, 2, "undefined leaves a cap as it was");
});

async function approved(o: Partial<DraftInput> = {}): Promise<string> {
  await arm();
  const d = await P.createLiveDraft(draft(o));
  assert.equal(d.ok, true, JSON.stringify(d));
  const id = (d as { command: { commandId: string } }).command.commandId;
  assert.equal((await P.confirmLiveCommand({ userId: U, commandId: id })).ok, true);
  return id;
}
async function blockedAt(id: string): Promise<{ reason: string; phase: Record<string, unknown> }> {
  const r = await P.dispatchLiveCommand({ userId: U, commandId: id }) as { ok: boolean; primaryReason?: string; reason: string };
  assert.equal(r.ok, false);
  const [row] = await db.select().from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, id));
  assert.equal(row!.status, "LIVE_BLOCKED", `${id} ${JSON.stringify(r)}`);
  assert.equal(row!.sentToMt5At, null, "never sent");
  return { reason: row!.rejectionReason!, phase: row!.dispatchGateSnapshot as Record<string, unknown> };
}

test("dispatch walk: a clean approved entry clears every earlier wall and stops at the unconfirmed broker feed", async () => {
  const { reason, phase } = await blockedAt(await approved());
  assert.equal(reason, P.BROKER_FEED_BLOCK_REASON, "no confirmed broker candles in a fresh database");
  assert.equal(phase.decision, "BLOCKED");
});

test("dispatch walls: an operator freeze, either kind, stops an approved entry", async () => {
  const full = await approved();
  await db.insert(userSlotAllocationTable).values({ userId: U, allocationStatus: "frozen" });
  assert.equal((await blockedAt(full)).reason, "USER_ALLOCATION_FROZEN");
  await db.delete(userSlotAllocationTable).where(eq(userSlotAllocationTable.userId, U));

  const trading = await approved();
  await db.insert(userSlotAllocationTable).values({ userId: U, tradingFrozen: true });
  const t = await blockedAt(trading);
  assert.deepEqual([t.reason, t.phase.allocationFreezeGate], ["USER_TRADING_FROZEN", true]);
  await db.delete(userSlotAllocationTable).where(eq(userSlotAllocationTable.userId, U));
});

test("dispatch walls: the operator-funded pilot gate", async () => {
  const id = await approved();
  S.pilot = { decision: "BLOCKED", primaryReason: "PILOT_CAPACITY_REACHED", blockReasons: ["PILOT_CAPACITY_REACHED"], evaluatedAt: new Date().toISOString() };
  const b = await blockedAt(id);
  assert.deepEqual([b.reason, b.phase.operatorFundedPilotGate], ["PILOT_CAPACITY_REACHED", true]);
});

test("dispatch walls: the platform emergency stop halts a new entry", async () => {
  const id = await approved();
  const rows = await db.select().from(globalTradingSettingsTable);
  const inserted = rows.length === 0;
  if (inserted) await db.insert(globalTradingSettingsTable).values({ emergencyKillSwitch: true, killSwitchReason: "qa" });
  else await db.update(globalTradingSettingsTable).set({ emergencyKillSwitch: true });
  try {
    const b = await blockedAt(id);
    assert.equal(b.reason, P.EMERGENCY_KILL_SWITCH_BLOCK_REASON);
    assert.ok((b.phase.platformStopSources as string[]).includes("platform_emergency_stop"));
  } finally {
    if (inserted) await db.delete(globalTradingSettingsTable);
    else for (const r of rows) await db.update(globalTradingSettingsTable).set({ emergencyKillSwitch: r.emergencyKillSwitch }).where(eq(globalTradingSettingsTable.id, r.id));
  }
});

test("dispatch walls: an active risk lock and close-only mode stop a new entry", async () => {
  const locked = await approved();
  await db.insert(riskLocksTable).values({ userId: U, lockType: "DAILY_LOSS", reason: "qa", isActive: true });
  const r = await blockedAt(locked);
  assert.ok(r.reason.startsWith(P.RISK_LOCK_BLOCK_REASON_PREFIX), r.reason);
  assert.equal(r.phase.riskLockGate, true);
  await db.delete(riskLocksTable).where(eq(riskLocksTable.userId, U));

  const closeOnly = await approved();
  await db.insert(userSlotAllocationTable).values({ userId: U, closeOnlyMode: true });
  assert.equal((await blockedAt(closeOnly)).reason, P.CLOSE_ONLY_BLOCK_REASON);
  await db.delete(userSlotAllocationTable).where(eq(userSlotAllocationTable.userId, U));
});

test("dispatch walls: entry price collar, signal age and correlation cluster caps", async () => {
  await P.updateUserSettings({ userId: U, maxEntryDeviationBps: 10 });
  const far = await approved({ referencePrice: 1.05 });
  const c = await blockedAt(far);
  assert.equal(c.reason, P.PRICE_DEVIATION_BLOCK_REASON, "1.05 vs ask 1.1002 is far beyond 10 bps");
  await P.updateUserSettings({ userId: U, maxEntryDeviationBps: null });

  await P.updateUserSettings({ userId: U, maxSignalAgeMs: 1000 });
  const old = await approved({ signalTimestamp: new Date(Date.now() - 3_600_000) });
  assert.equal((await blockedAt(old)).reason, P.SIGNAL_TOO_OLD_BLOCK_REASON);
  await P.updateUserSettings({ userId: U, maxSignalAgeMs: null });

  await P.updateUserSettings({ userId: U, maxClusterPositions: 1 });
  await db.insert(arxLiveCommandsTable).values({
    commandId: `${TAG}-inflight`, userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", status: "SENT_TO_MT5_LIVE",
    symbol: "GBPUSD", side: "BUY", orderType: "MARKET_BUY", requestedVolume: 0.01,
  });
  const clustered = await approved();
  const k = await blockedAt(clustered);
  assert.ok(k.reason.startsWith(P.CLUSTER_BLOCK_REASON_PREFIX), k.reason);
  await P.updateUserSettings({ userId: U, maxClusterPositions: null });
  await db.delete(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, `${TAG}-inflight`));
});

test("dispatch walk: past a confirmed feed, the weekly drawdown ceiling fails closed without reference equity", async () => {
  S.feed = { verdict: "LIVE", feedSource: "mt5_broker", derivBacked: false };
  const b = await blockedAt(await approved());
  assert.equal(b.reason, P.WEEKLY_DRAWDOWN_BLOCK_REASON);
  assert.deepEqual([b.phase.weeklyDrawdownGate, b.phase.referenceEquityUsd], [true, null]);
});

test("dispatch walk: with reference equity, the pre-trade risk governor refuses an entry it cannot measure, naming every rule", async () => {
  S.feed = { verdict: "LIVE", feedSource: "mt5_broker", derivBacked: false };
  await db.insert(userSlotAllocationTable).values({ userId: U, allocatedFunds: 10_000 });
  try {
    const b = await blockedAt(await approved());
    assert.match(b.reason, /^RISK_GOVERNOR_BLOCK:/);
    for (const rule of ["broker_unavailable", "stale_market_data", "max_portfolio_exposure"]) assert.ok(b.reason.includes(rule), rule);
    const rules = b.phase.riskRules as Array<{ rule: string; outcome: string }>;
    assert.equal(rules.find((r) => r.rule === "max_position_size")!.outcome, "PASS", "0.05 lots is inside the platform cap");
    assert.ok(rules.filter((r) => r.outcome === "BLOCK").length >= 3);
  } finally {
    await db.delete(userSlotAllocationTable).where(eq(userSlotAllocationTable.userId, U));
  }
});

test("cancel loses to a dispatch that sent the command first: it stays SENT, nothing is released", async () => {
  const id = `${TAG}-cancel-race`;
  await db.insert(arxLiveCommandsTable).values({
    commandId: id, userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", status: "LIVE_APPROVED",
    symbol: "EURUSD", side: "BUY", orderType: "MARKET_BUY", requestedVolume: 0.01,
  });
  const r = await withCompetingWrite(
    "update arx_live_commands set status = 'SENT_TO_MT5_LIVE' where command_id = $1", [id],
    () => P.cancelLiveCommand({ userId: U, commandId: id, reason: "qa race" }),
  );
  assert.deepEqual(r, { ok: false, reason: "BAD_STATE", currentStatus: "SENT_TO_MT5_LIVE" });
  const [row] = await db.select().from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, id));
  assert.deepEqual([row!.status, row!.rejectionReason], ["SENT_TO_MT5_LIVE", null], "the command at the broker is never marked cancelled");
  await db.delete(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, id));
});
