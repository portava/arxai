// Instant-trade router (executeInstant / validateInstant): the one-click
// toggle, the Eleanor authorization layer and its count caps, master-live
// access, the per-user submit bucket, the handshake, the open-order rules,
// the per-user submit lock, close / partial close / close-all and modify.
// DB tests: the staged trade pipeline, the master-live access gate, the
// handshake, the broker symbol directory, the quote router, the AACI
// advisory and the broker position reads are stubbed, so no command is ever
// drafted for real. One-click settings, the one-click audit, Eleanor command
// rows and the advisory submit lock run against Postgres.
//
// Run: pnpm run test:instant-trade-router

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, before, after } from "node:test";
import assert from "node:assert/strict";

type Pos = { id: number; userId: number; brokerTicket: string | null; symbol: string; side: string; volume: number; stopLoss: number | null; takeProfit: number | null };
const S = {
  calls: [] as Array<{ step: string; args: Record<string, unknown> }>,
  draft: null as Record<string, unknown> | null,
  confirm: null as Record<string, unknown> | null,
  dispatch: { ok: true } as Record<string, unknown>,
  draftDelayMs: 0,
  dispatchThrowsFor: null as string | null,
  access: { decision: "PASS" } as Record<string, unknown>,
  hs: { ok: true } as Record<string, unknown>,
  resolve: null as Record<string, unknown> | null,
  quote: null as { bid: number; ask: number } | null,
  aaci: [] as string[],
  positions: [] as Pos[],
};
let seq = 0;

const realPipeline = await import("../../tradeEngine/pipeline.js");
mock.module("../../tradeEngine/pipeline.js", {
  namedExports: {
    ...realPipeline,
    draftTrade: async (route: { kind: string }, args: Record<string, unknown>) => {
      S.calls.push({ step: `draft:${route.kind}`, args });
      if (S.draftDelayMs) await new Promise((r) => setTimeout(r, S.draftDelayMs));
      return S.draft ?? { ok: true, command: { commandId: `qa-it-${process.pid}-${++seq}` } };
    },
    confirmTrade: async (_r: unknown, args: Record<string, unknown>) => { S.calls.push({ step: "confirm", args }); return S.confirm ?? { ok: true }; },
    dispatchTrade: async (_r: unknown, args: Record<string, unknown>) => {
      S.calls.push({ step: "dispatch", args });
      const lastDraft = [...S.calls].reverse().find((c) => c.step === "draft:OPS");
      if (S.dispatchThrowsFor && lastDraft?.args.brokerTicket === S.dispatchThrowsFor) throw new Error("bridge write failed");
      return S.dispatch;
    },
  },
});
const realAccess = await import("../../mt5/userMasterLiveAccessGate.js");
mock.module("../../mt5/userMasterLiveAccessGate.js", {
  namedExports: { ...realAccess, loadAndEvaluateUserMasterLiveAccessGate: async () => S.access },
});
const realHs = await import("../../security/handshake.js");
mock.module("../../security/handshake.js", {
  namedExports: { ...realHs, enforceSensitiveAction: async () => S.hs },
});
const realDir = await import("../../mt5/symbolDirectory.js");
mock.module("../../mt5/symbolDirectory.js", {
  namedExports: {
    ...realDir,
    resolveBrokerSymbol: async (_u: number, requested: string) => S.resolve ?? { ok: false, reasonCode: "SYMBOL_NOT_FOUND", requested },
  },
});
const realRouter = await import("../../data/marketDataRouter.js");
mock.module("../../data/marketDataRouter.js", {
  namedExports: {
    ...realRouter,
    routeQuote: async () => { if (!S.quote) throw new Error("no quote"); return { quote: S.quote }; },
  },
});
const realAaci = await import("../../aaci/manualAdvisory.js");
mock.module("../../aaci/manualAdvisory.js", {
  namedExports: { ...realAaci, recordManualAaciAdvisory: async (a: { symbol: string }) => { S.aaci.push(a.symbol); } },
});
const realOpen = await import("../../positions/openPositions.js");
mock.module("../../positions/openPositions.js", {
  namedExports: {
    ...realOpen,
    selectLiveOpenPositions: async (_cols: unknown, o: { userId: number }) => S.positions.filter((p) => p.userId === o.userId),
  },
});
const realByTicket = await import("../../positions/livePositionByTicket.js");
mock.module("../../positions/livePositionByTicket.js", {
  namedExports: {
    ...realByTicket,
    findLivePositionByTicket: async (a: { userId: number; ticket: string }) => {
      const row = S.positions.find((p) => p.userId === a.userId && p.brokerTicket === a.ticket);
      return row ? { ok: true, row } : { ok: true, row: null };
    },
  },
});
const realPhaseB = await import("../phaseBConfig.js");
mock.module("../phaseBConfig.js", {
  namedExports: { ...realPhaseB, resolveLiveBrokerExecutionEnabledAsync: async () => true },
});

const { db, usersTable, userOneClickSettingsTable, oneClickAuditTable, eleanorCommandsTable } = await import("@workspace/db");
const { eq, inArray, desc } = await import("drizzle-orm");
const I = await import("../instantTrade.js");

const EMAILS = [0, 1].map((i) => `qa-instant-router-${process.pid}-${i}@arx.invalid`);
let U = 0, U2 = 0;

async function settings(userId: number, over: Partial<typeof userOneClickSettingsTable.$inferInsert>) {
  await db.delete(userOneClickSettingsTable).where(eq(userOneClickSettingsTable.userId, userId));
  await db.insert(userOneClickSettingsTable).values({ userId, liveOneClickEnabled: true, perUserSubmitsPerMinute: 120, ...over });
}
async function lastAudit(userId = U) {
  const [a] = await db.select().from(oneClickAuditTable).where(eq(oneClickAuditTable.userId, userId)).orderBy(desc(oneClickAuditTable.id)).limit(1);
  return { action: a?.action, meta: a?.metadata ? JSON.parse(a.metadata) as Record<string, unknown> : null };
}
const live = (over: Partial<Parameters<typeof I.executeInstant>[0]["intent"]> = {}) => ({
  source: "trade_panel" as const, action: "BUY" as const, accountMode: "live" as const,
  symbol: `QA${++seq}USD`, volume: 0.02, stopLoss: null, takeProfit: null, ...over,
});
const steps = () => S.calls.map((c) => c.step);

before(async () => {
  await db.delete(usersTable).where(inArray(usersTable.email, EMAILS));
  const rows = await db.insert(usersTable).values(EMAILS.map((email) => ({ email, name: "QA instant router", role: "USER", isSystemUser: true })))
    .returning({ id: usersTable.id });
  [U, U2] = [rows[0]!.id, rows[1]!.id];
});
beforeEach(async () => {
  Object.assign(S, {
    calls: [], draft: null, confirm: null, dispatch: { ok: true }, draftDelayMs: 0, dispatchThrowsFor: null,
    access: { decision: "PASS" }, hs: { ok: true }, resolve: null, quote: null, aaci: [], positions: [],
  });
  await db.delete(eleanorCommandsTable).where(inArray(eleanorCommandsTable.userId, [U, U2]));
  await settings(U, {});
});
after(async () => {
  for (const t of [oneClickAuditTable, userOneClickSettingsTable, eleanorCommandsTable]) {
    await db.delete(t).where(inArray(t.userId, [U, U2]));
  }
  await db.delete(usersTable).where(inArray(usersTable.id, [U, U2]));
});

// ---------------------------------------------------------------- entry gates

test("demo account mode is refused for the live router, execute and validate both audited", async () => {
  const r = await I.executeInstant({ userId: U, intent: live({ accountMode: "demo" }) });
  assert.deepEqual([r.ok, !r.ok && r.httpStatus, !r.ok && r.error], [false, 400, "UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE"]);
  assert.equal((await lastAudit()).action, "INSTANT_EXECUTE_REJECTED");
  const v = await I.validateInstant({ userId: U, intent: live({ accountMode: "demo" }) });
  assert.equal(!v.ok && v.error, "UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE");
  assert.equal((await lastAudit()).action, "INSTANT_VALIDATE");
  assert.deepEqual(steps(), []);
});

test("one-click off refuses an open (412) but never a close; first use creates the settings row", async () => {
  await db.delete(userOneClickSettingsTable).where(eq(userOneClickSettingsTable.userId, U2));
  const r = await I.executeInstant({ userId: U2, intent: live() });
  assert.equal(!r.ok && r.httpStatus, 412);
  assert.equal(!r.ok && r.error, "LIVE_ONE_CLICK_DISABLED");
  const [row] = await db.select().from(userOneClickSettingsTable).where(eq(userOneClickSettingsTable.userId, U2));
  assert.equal(row?.liveOneClickEnabled, false, "default settings row was created");
  const v = await I.validateInstant({ userId: U2, intent: live() });
  assert.equal(!v.ok && v.error, "LIVE_ONE_CLICK_DISABLED");

  S.positions = [{ id: 1, userId: U2, brokerTicket: "8001", symbol: "EURUSD", side: "BUY", volume: 0.1, stopLoss: null, takeProfit: null }];
  const c = await I.executeInstant({ userId: U2, intent: live({ action: "CLOSE", positionId: "8001" }) });
  assert.equal(c.ok, true, "a close is always allowed");
  // the armed flag alone also enables opens
  await settings(U2, { liveOneClickEnabled: false, oneClickArmed: true });
  assert.equal((await I.executeInstant({ userId: U2, intent: live() })).ok, true);
});

test("master-live access BLOCKED refuses execute and validate with the gate's reason", async () => {
  S.access = { decision: "BLOCKED", primaryReason: "USER_NOT_APPROVED_FOR_MASTER_LIVE" };
  const r = await I.executeInstant({ userId: U, intent: live() });
  assert.equal(!r.ok && r.error, "MASTER_LIVE_USER_ACCESS_BLOCKED");
  assert.equal(!r.ok && r.primaryReason, "USER_NOT_APPROVED_FOR_MASTER_LIVE");
  const v = await I.validateInstant({ userId: U, intent: live() });
  assert.equal(!v.ok && v.primaryReason, "USER_NOT_APPROVED_FOR_MASTER_LIVE");
  assert.equal((await lastAudit()).meta?.decision, "BLOCKED");
});

test("the per-user submit bucket refuses past its capacity (429)", async () => {
  await settings(U2, { perUserSubmitsPerMinute: 1 });
  assert.equal((await I.executeInstant({ userId: U2, intent: live() })).ok, true);
  const r = await I.executeInstant({ userId: U2, intent: live() });
  assert.equal(!r.ok && r.httpStatus, 429);
  assert.equal(!r.ok && r.error, "USER_SUBMIT_RATE_LIMITED");
});

test("a handshake BLOCK refuses with its reason code", async () => {
  S.hs = { ok: false, reasonCode: "HANDSHAKE_IDENTITY_FAILED" };
  const r = await I.executeInstant({ userId: U, intent: live() });
  assert.equal(!r.ok && r.error, "HANDSHAKE_IDENTITY_FAILED");
  assert.equal((await lastAudit()).meta?.blockReason, "HANDSHAKE_IDENTITY_FAILED");
});

// ---------------------------------------------------------------- Eleanor layer

test("Eleanor: authority OFF / ADVISE_ONLY / AI_AUTO each refuse before any draft", async () => {
  for (const [authority, reason] of [["OFF", "ELEANOR_TRADING_NOT_ENABLED"], ["ADVISE_ONLY", "ELEANOR_ADVISE_ONLY_MODE"], ["AI_AUTO", "ELEANOR_AI_AUTO_NOT_ENABLED"]] as const) {
    await settings(U, { eleanorExecutionAuthority: authority });
    const r = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text" }) });
    assert.equal(!r.ok && r.error, reason, authority);
    const v = await I.validateInstant({ userId: U, intent: live({ source: "eleanor_voice" }) });
    assert.equal(!v.ok && v.error, reason, `validate ${authority}`);
  }
  assert.deepEqual(steps(), []);
});

test("Eleanor AI_ASSISTED: each action needs its own permission flag", async () => {
  // Risk-reducing permissions default ON and opens default OFF; switch all off.
  await settings(U, {
    eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorCloseCommands: false, allowEleanorPartialClose: false,
    allowEleanorModifyCommands: false, allowEleanorBreakEven: false,
  });
  S.positions = [{ id: 2, userId: U, brokerTicket: "8002", symbol: "EURUSD", side: "BUY", volume: 0.5, stopLoss: 1.0, takeProfit: 1.2 }];
  const cases: Array<[Partial<Parameters<typeof I.executeInstant>[0]["intent"]>, string]> = [
    [{ action: "BUY" }, "ELEANOR_OPEN_COMMANDS_NOT_ENABLED"],
    [{ action: "CLOSE", positionId: "8002" }, "ELEANOR_CLOSE_COMMANDS_NOT_ENABLED"],
    [{ action: "CLOSE", positionId: "8002", eleanorCommandKind: "partial_close", closeVolume: 0.1 }, "ELEANOR_PARTIAL_CLOSE_NOT_ENABLED"],
    [{ action: "MODIFY_SL_TP", positionId: "8002", newStopLoss: 1.1 }, "ELEANOR_MODIFY_COMMANDS_NOT_ENABLED"],
    [{ action: "MODIFY_SL_TP", positionId: "8002", eleanorCommandKind: "MOVE_SL_TO_BREAKEVEN" }, "ELEANOR_BREAK_EVEN_NOT_ENABLED"],
  ];
  for (const [over, reason] of cases) {
    const r = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", ...over }) });
    assert.equal(!r.ok && r.error, reason, JSON.stringify(over));
  }
  await settings(U, {
    eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorCloseCommands: true, allowEleanorPartialClose: true,
    allowEleanorModifyCommands: true, allowEleanorBreakEven: true,
  });
  for (const [over] of cases.slice(1)) {
    const r = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", ...over }) });
    assert.equal(r.ok, true, JSON.stringify(over));
  }
});

test("Eleanor opens: lot cap, symbol and asset-class allowlists; closes are never held by them", async () => {
  await settings(U, {
    eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorOpenCommands: true, allowEleanorCloseCommands: true,
    maxEleanorLotPerTrade: 0.05, allowedEleanorSymbols: JSON.stringify(["eurusd", "XAUUSD", ""]), allowedEleanorAssetClasses: JSON.stringify(["forex"]),
  });
  const r1 = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", symbol: "EURUSD", volume: 0.06 }) });
  assert.equal(!r1.ok && r1.error, "ELEANOR_LOT_CAP_EXCEEDED");
  const r2 = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", symbol: "GBPUSD", volume: 0.01 }) });
  assert.equal(!r2.ok && r2.error, "ELEANOR_SYMBOL_NOT_ALLOWED");
  const r3 = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", symbol: "XAUUSD", volume: 0.01 }) });
  assert.equal(!r3.ok && r3.error, "ELEANOR_ASSET_CLASS_NOT_ALLOWED");
  const ok = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", symbol: "eurusd", volume: 0.05 }) });
  assert.equal(ok.ok, true);
  S.positions = [{ id: 3, userId: U, brokerTicket: "8003", symbol: "GBPJPY", side: "SELL", volume: 9, stopLoss: null, takeProfit: null }];
  const close = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_voice", action: "CLOSE", positionId: "8003" }) });
  assert.equal(close.ok, true, "a close is never held by an Eleanor allowlist or lot cap");
  // a malformed allowlist means no allowlist
  await settings(U, { eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorOpenCommands: true, allowedEleanorSymbols: "not json" });
  assert.equal((await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text", symbol: "GBPUSD" }) })).ok, true);
});

test("Eleanor count caps: open positions and today's dispatched Eleanor opens", async () => {
  await settings(U, { eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorOpenCommands: true, maxEleanorOpenPositions: 1 });
  S.positions = [{ id: 4, userId: U, brokerTicket: "8004", symbol: "EURUSD", side: "BUY", volume: 0.01, stopLoss: null, takeProfit: null }];
  const a = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text" }) });
  assert.equal(!a.ok && a.error, "ELEANOR_MAX_OPEN_POSITIONS_REACHED");
  S.positions = [];

  await settings(U, { eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorOpenCommands: true, maxEleanorDailyTrades: 2 });
  const row = (status: string, action = "OPEN_TRADE") => ({
    userId: U, source: "eleanor_text", commandKind: "OPEN", action, status,
    fingerprint: `qa-${process.pid}-${++seq}`, idempotencyKey: `qa-${process.pid}-${seq}`,
  });
  await db.insert(eleanorCommandsTable).values([row("COMPLETED"), row("FAILED"), row("DISPATCHED", "CLOSE_TRADE")]);
  assert.equal((await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text" }) })).ok, true, "only 1 counted open today");
  await db.insert(eleanorCommandsTable).values(row("EXECUTING"));
  const b = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text" }) });
  assert.equal(!b.ok && b.error, "ELEANOR_DAILY_TRADE_LIMIT_REACHED");
  // a manual trade is never counted against Eleanor's caps
  assert.equal((await I.executeInstant({ userId: U, intent: live() })).ok, true);
});

// ---------------------------------------------------------------- open

test("open: the one-click lot cap, a missing symbol and a missing volume are refused before any draft", async () => {
  await settings(U, { maxLotPerClick: 0.5 });
  const a = await I.executeInstant({ userId: U, intent: live({ oneClick: true, volume: 0.6 }) });
  assert.equal(!a.ok && a.error, "LOT_EXCEEDS_ONE_CLICK_CAP");
  assert.deepEqual(!a.ok && a.detail, { maxLotPerClick: 0.5, requested: 0.6 });
  assert.equal((await I.executeInstant({ userId: U, intent: live({ oneClick: false, volume: 0.6 }) })).ok, true, "cap applies to one-click only");
  const b = await I.executeInstant({ userId: U, intent: live({ symbol: "  " }) });
  assert.equal(!b.ok && b.error, "MISSING_SYMBOL");
  const c = await I.executeInstant({ userId: U, intent: live({ volume: 0 }) });
  assert.equal(!c.ok && c.error, "MISSING_VOLUME");
  assert.equal(S.calls.filter((x) => x.step.startsWith("draft")).length, 1);
});

test("open: the typed label is resolved to the exact broker symbol; an ambiguous label is refused (409)", async () => {
  S.resolve = { ok: true, brokerSymbol: "Volatility 75 Index" };
  const r = await I.executeInstant({ userId: U, intent: live({ symbol: "volatility 75 index" }) });
  assert.equal(r.ok, true);
  assert.equal(S.calls[0]!.args.symbol, "Volatility 75 Index");
  assert.equal(S.calls[0]!.args.sourcePage, "INSTANT_TRADE_PANEL");
  assert.deepEqual(S.aaci, ["Volatility 75 Index"]);

  S.resolve = { ok: false, reasonCode: "SYMBOL_AMBIGUOUS", candidates: [{ brokerSymbol: "V75" }, { symbol: "V75 (1s)" }] };
  const a = await I.executeInstant({ userId: U, intent: live({ symbol: "V75*" }) });
  assert.equal(!a.ok && a.httpStatus, 409);
  assert.deepEqual(!a.ok && a.detail, { candidates: ["V75", "V75 (1s)"] });
});

test("open: pending-order side rules, protection sides and expiration are checked against the live quote", async () => {
  S.quote = { bid: 1.1, ask: 1.1002 };
  const wrongSide = await I.executeInstant({ userId: U, intent: live({ orderType: "BUY_LIMIT", price: 1.2 }) });
  assert.equal(!wrongSide.ok && wrongSide.error, "PENDING_PRICE_WRONG_SIDE");
  const noPrice = await I.executeInstant({ userId: U, intent: live({ orderType: "BUY_STOP" }) });
  assert.equal(!noPrice.ok && noPrice.error, "MISSING_PENDING_PRICE");
  const badSl = await I.executeInstant({ userId: U, intent: live({ stopLoss: 1.2 }) });
  assert.equal(!badSl.ok && badSl.error, "STOP_LOSS_WRONG_SIDE");
  const past = await I.executeInstant({ userId: U, intent: live({ orderType: "BUY_LIMIT", price: 1.09, expiration: "2020-01-01T00:00:00Z" }) });
  assert.equal(!past.ok && past.error, "EXPIRATION_IN_PAST");
  const mismatch = await I.executeInstant({ userId: U, intent: live({ orderType: "SELL_LIMIT", price: 1.2 }) });
  assert.equal(!mismatch.ok && mismatch.error, "ORDER_TYPE_SIDE_MISMATCH");
  assert.deepEqual(steps(), []);

  const exp = new Date(Date.now() + 3_600_000).toISOString();
  const ok = await I.executeInstant({ userId: U, intent: live({ orderType: "buy stop limit", price: 1.11, stopLimitPrice: 1.105, stopLoss: 1.09, expiration: exp }) });
  assert.equal(ok.ok, true);
  const d = S.calls[0]!.args;
  assert.equal(d.commandType, "PLACE_LIVE_PENDING_ORDER");
  assert.equal(d.orderType, "BUY_STOP_LIMIT");
  assert.equal((d.payload as Record<string, unknown>).stopLimitPrice, 1.105);
  assert.equal((d.payload as Record<string, unknown>).expirationEpoch, Math.floor(Date.parse(exp) / 1000));

  // no quote: the side check is skipped and the broker decides
  S.quote = null; S.calls = [];
  assert.equal((await I.executeInstant({ userId: U, intent: live({ action: "SELL", orderType: "SELL_LIMIT", price: 0.5 }) })).ok, true);
});

test("open: the per-symbol cooldown refuses a second submit within 500 ms", async () => {
  const symbol = `QACOOL${process.pid}`;
  assert.equal((await I.executeInstant({ userId: U, intent: live({ symbol }) })).ok, true);
  const r = await I.executeInstant({ userId: U, intent: live({ symbol }) });
  assert.equal(!r.ok && r.error, "SYMBOL_COOLDOWN");
});

test("open: the no-stop-loss override applies only when the user allows it and no stop was given", async () => {
  await settings(U, { allowOrdersWithoutStopLoss: true });
  await I.executeInstant({ userId: U, intent: live() });
  await I.executeInstant({ userId: U, intent: live({ stopLoss: 1.0 }) });
  assert.deepEqual(S.calls.filter((c) => c.step === "draft:ENTRY").map((c) => c.args.allowNoStopLossThisDraft), [true, false]);
  assert.equal((await lastAudit()).meta?.noSlOverrideApplied, false);
});

test("open: prepareOnly stops after the draft; refusals at draft, confirm and dispatch carry their reason", async () => {
  const p = await I.executeInstant({ userId: U, intent: live({ source: "self_trade", prepareOnly: true, selfTradeAgentId: 7 }) });
  assert.equal(p.ok, true);
  assert.deepEqual(steps(), ["draft:ENTRY"]);
  assert.ok((S.calls[0]!.args.payload as Record<string, unknown>).selfTradeSymbolBinding);
  assert.deepEqual(S.aaci, [], "self-trade has its own AACI gate");

  S.calls = []; S.draft = { ok: false, reason: "MISSING_STOP_LOSS" };
  const a = await I.executeInstant({ userId: U, intent: live() });
  assert.deepEqual([!a.ok && a.httpStatus, !a.ok && a.error], [409, "MISSING_STOP_LOSS"]);
  S.draft = null;

  S.confirm = { ok: false, reason: "STATE_CHANGED" };
  const b = await I.executeInstant({ userId: U, intent: live() });
  assert.equal(!b.ok && b.error, "STATE_CHANGED");
  assert.ok(!b.ok && b.commandId, "the command id is kept for the evidence trail");
  S.confirm = null;

  S.dispatch = { ok: false, reason: "LIVE_BLOCKED", primaryReason: "KILL_SWITCH", blockingReasonCode: "KS" };
  const c = await I.executeInstant({ userId: U, intent: live() });
  assert.equal(!c.ok && c.error, "LIVE_BLOCKED");
  assert.equal(!c.ok && c.primaryReason, "KILL_SWITCH");
  assert.equal(!c.ok && c.blockingReasonCode, "KS");
  const audit = await lastAudit();
  assert.equal(audit.action, "INSTANT_EXECUTE_REJECTED");
  assert.equal(audit.meta?.stage, "dispatch");
  assert.equal(audit.meta?.primaryReason, "KILL_SWITCH");
});

test("open: a second submit while the first holds the per-user lock is refused (409 USER_SUBMIT_LOCKED)", async () => {
  S.draftDelayMs = 300;
  const [a, b] = await Promise.all([
    I.executeInstant({ userId: U, intent: live() }),
    new Promise((r) => setTimeout(r, 80)).then(() => I.executeInstant({ userId: U, intent: live() })),
  ]);
  assert.equal(a.ok, true);
  assert.equal(!b.ok && b.error, "USER_SUBMIT_LOCKED");
});

// ---------------------------------------------------------------- close / close-all / modify

test("close: a missing ticket, an unknown ticket and an unattributed self-trade target are refused", async () => {
  const a = await I.executeInstant({ userId: U, intent: live({ action: "CLOSE" }) });
  assert.equal(!a.ok && a.error, "MISSING_POSITION_ID");
  const b = await I.executeInstant({ userId: U, intent: live({ action: "CLOSE", positionId: "404" }) });
  assert.deepEqual([!b.ok && b.httpStatus, !b.ok && b.error], [404, "POSITION_NOT_FOUND"]);
  const c = await I.executeInstant({ userId: U, intent: live({ action: "CLOSE", positionId: "1", source: "self_trade" }) });
  assert.deepEqual([!c.ok && c.httpStatus, !c.ok && c.error], [409, "MANAGEMENT_TARGET_REQUIRED"]);
  const m = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP", positionId: "1", selfTradeDecisionId: 3 }) });
  assert.equal(!m.ok && m.error, "MANAGEMENT_TARGET_REQUIRED");
});

test("close: a partial volume below the position closes only that much; at or above it is a full close", async () => {
  S.positions = [{ id: 10, userId: U, brokerTicket: "9010", symbol: "EURUSD", side: "SELL", volume: 0.3, stopLoss: null, takeProfit: null }];
  await I.executeInstant({ userId: U, intent: live({ action: "CLOSE", positionId: "9010", closeVolume: 0.1 }) });
  assert.equal((await lastAudit()).meta?.partial, true);
  await I.executeInstant({ userId: U, intent: live({ action: "CLOSE", positionId: "9010", closeVolume: 0.3 }) });
  await I.executeInstant({ userId: U, intent: live({ action: "CLOSE", positionId: "9010" }) });
  const drafts = S.calls.filter((c) => c.step === "draft:OPS").map((c) => c.args);
  assert.deepEqual(drafts.map((d) => d.volume), [0.1, 0.3, 0.3]);
  assert.ok(drafts.every((d) => d.commandType === "CLOSE_LIVE_POSITION" && d.positionRowId === 10 && d.side === "SELL" && d.sourcePage === "INSTANT_CLOSE"));

  S.dispatch = { ok: false, primaryReason: "BRIDGE_STALE" };
  const r = await I.executeInstant({ userId: U, intent: live({ action: "CLOSE", positionId: "9010" }) });
  assert.equal(!r.ok && r.error, "BRIDGE_STALE");
  assert.equal((await lastAudit()).action, "INSTANT_CLOSE_REJECTED");
});

test("close-all: every open position gets its close; one failure or throw never stops the rest", async () => {
  const p = (id: number, ticket: string | null) => ({ id, userId: U, brokerTicket: ticket, symbol: "EURUSD", side: "BUY", volume: 0.01, stopLoss: null, takeProfit: null });
  S.positions = [p(20, "9020"), p(21, null), p(22, "9022"), p(23, "9023"), { ...p(24, "9024"), userId: U2 }];
  S.dispatchThrowsFor = "9022";
  const r = await I.executeInstant({ userId: U, intent: live({ action: "CLOSE_ALL" }) });
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.httpStatus, 207);
  const d = (r as { detail: { total: number; closed: number; results: Array<{ positionId: string | null; ok: boolean; reason: string | null }> } }).detail;
  assert.equal(d.total, 4, "only this user's positions");
  assert.equal(d.closed, 2);
  assert.deepEqual(d.results.map((x) => [x.positionId, x.ok]), [["9020", true], [null, false], ["9022", false], ["9023", true]]);
  assert.equal(d.results[1]!.reason, "POSITION_MISSING_BROKER_TICKET");
  assert.match(d.results[2]!.reason!, /^CLOSE_THREW: bridge write failed/);
  assert.equal((await lastAudit()).action, "INSTANT_CLOSE_ALL_REJECTED");

  S.positions = [p(25, "9025")]; S.dispatchThrowsFor = null;
  const ok = await I.executeInstant({ userId: U, intent: live({ action: "CLOSE_ALL" }) });
  assert.equal(ok.ok, true);
  assert.equal((await lastAudit()).action, "INSTANT_CLOSE_ALL_ACCEPTED");
});

test("modify: keeps the stored SL/TP for a side not given; refusals at each stage carry their reason", async () => {
  S.positions = [{ id: 30, userId: U, brokerTicket: "9030", symbol: "GBPUSD", side: "BUY", volume: 0.2, stopLoss: 1.25, takeProfit: 1.3 }];
  const ok = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP", positionId: "9030", newStopLoss: 1.26, source: "chart_drag" }) });
  assert.equal(ok.ok, true);
  const d = S.calls[0]!.args;
  assert.deepEqual([d.commandType, d.newStopLoss, d.newTakeProfit, d.positionRowId, d.sourcePage], ["MODIFY_LIVE_SLTP", 1.26, 1.3, 30, "INSTANT_MODIFY_CHART_DRAG"]);

  const missing = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP" }) });
  assert.equal(!missing.ok && missing.error, "MISSING_POSITION_ID");
  const unknown = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP", positionId: "1" }) });
  assert.equal(!unknown.ok && unknown.error, "POSITION_NOT_FOUND");

  S.draft = { ok: false, primaryReason: "SL_INSIDE_STOPS_LEVEL" };
  const a = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP", positionId: "9030" }) });
  assert.equal(!a.ok && a.error, "SL_INSIDE_STOPS_LEVEL");
  S.draft = null;
  S.confirm = { ok: false, reason: "EXPIRED" };
  const b = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP", positionId: "9030" }) });
  assert.equal(!b.ok && b.error, "EXPIRED");
  S.confirm = null;
  S.dispatch = { ok: false, reason: "LIVE_BLOCKED", primaryReason: "KILL_SWITCH" };
  const c = await I.executeInstant({ userId: U, intent: live({ action: "MODIFY_SL_TP", positionId: "9030" }) });
  assert.equal(!c.ok && c.error, "KILL_SWITCH");
  assert.equal((await lastAudit()).meta?.blockReason, "KILL_SWITCH");
});

test("validate: a passing preview audits PASS and never drafts", async () => {
  const v = await I.validateInstant({ userId: U, intent: live({ action: "CLOSE_ALL" }) });
  assert.equal(v.ok, true);
  assert.deepEqual(v.ok && v.detail, { validate: true, serverLiveExecutionEnabled: true });
  assert.equal((await lastAudit()).meta?.decision, "PASS");
  assert.deepEqual(steps(), []);
});

test("validate applies Eleanor's count caps like execute: no PASS for an open execute would refuse", async () => {
  await settings(U, { eleanorExecutionAuthority: "AI_ASSISTED", allowEleanorOpenCommands: true, maxEleanorOpenPositions: 1 });
  S.positions = [{ id: 40, userId: U, brokerTicket: "9040", symbol: "EURUSD", side: "BUY", volume: 0.01, stopLoss: null, takeProfit: null }];
  const v = await I.validateInstant({ userId: U, intent: live({ source: "eleanor_text" }) });
  assert.equal(!v.ok && v.error, "ELEANOR_MAX_OPEN_POSITIONS_REACHED");
  const e = await I.executeInstant({ userId: U, intent: live({ source: "eleanor_text" }) });
  assert.equal(!e.ok && e.error, "ELEANOR_MAX_OPEN_POSITIONS_REACHED");
  assert.equal((await lastAudit()).action, "INSTANT_EXECUTE_REJECTED");
});
