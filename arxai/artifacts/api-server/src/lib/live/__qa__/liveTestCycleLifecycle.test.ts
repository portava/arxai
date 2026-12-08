// Live Test Cycle lifecycle: precheck, dry-run preview, start (every refusal
// leg and the PASS leg), the open/close state machine, realised P/L and the
// operator resolve. DB tests: the trade pipeline, the live-command cancel, the
// broker position lookup and the bridge / arming / venue / master-switch reads
// are stubbed, so no command ever reaches an EA or a broker. The cycle rows,
// the live command rows, the audit rows, the master-live access row and the
// contract-size / account-currency lookups run against Postgres.
//
// Run: pnpm run test:live-test-cycle-lifecycle

process.env.SESSION_SECRET ??= "qa-only-disposable-session-secret-for-command-integrity";

import { test, mock, beforeEach, before, after } from "node:test";
import assert from "node:assert/strict";

type Refusal = { ok: false; reason: string; detail?: string };
type Pos = { closedAt: Date | null; lastSyncedAt: Date | null } | null;
const S = {
  calls: [] as string[],
  draft: null as Refusal | null,
  closeDraft: null as Refusal | null,
  confirm: null as Refusal | null,
  dispatch: { ok: true } as Record<string, unknown>,
  nextCommandId: "",
  cancelled: [] as string[],
  pos: null as Pos,
  master: true,
  venue: { allowed: true, reasons: [] as string[] },
  arming: { isArmed: true, armedAt: new Date("2026-12-08T00:00:00Z"), killSwitchEngaged: false, killSwitchReason: null } as Record<string, unknown> | null,
  bridge: null as Record<string, unknown> | null,
  openPositions: [] as Array<{ id: number }>,
};

const goodBridge = () => ({
  lastHeartbeat: new Date(Date.now() - 2_000),
  clockDriftSeverity: "OK",
  clockDriftSeconds: 0.4,
  accountType: "real",
  eaVersion: "1.36",
  capabilities: { eaInputs: { enableLiveExecution: true, readOnlyMode: false, algoTradingAllowed: true, terminalConnected: true } },
});

let cmdSeq = 0;
const realPipeline = await import("../../tradeEngine/pipeline.js");
mock.module("../../tradeEngine/pipeline.js", {
  namedExports: {
    ...realPipeline,
    draftTrade: async (route: { kind: string }, args: Record<string, unknown>) => {
      S.calls.push(`draft:${route.kind}:${String(args.sourcePage)}`);
      const refusal = route.kind === "OPS" ? S.closeDraft : S.draft;
      if (refusal) return refusal;
      const commandId = S.nextCommandId || `qa-ltc-cmd-${process.pid}-${++cmdSeq}`;
      S.nextCommandId = "";
      return { ok: true, command: { commandId } };
    },
    confirmTrade: async (_r: unknown, a: { commandId: string }) => { S.calls.push(`confirm:${a.commandId}`); return S.confirm ?? { ok: true }; },
    dispatchTrade: async (_r: unknown, a: { commandId: string }) => { S.calls.push(`dispatch:${a.commandId}`); return S.dispatch; },
  },
});
const realLcp = await import("../liveCommandPipeline.js");
mock.module("../liveCommandPipeline.js", {
  namedExports: {
    ...realLcp,
    cancelLiveCommand: async (a: { commandId: string }) => { S.cancelled.push(a.commandId); return { ok: true }; },
  },
});
const realPos = await import("../../positions/livePositionByTicket.js");
mock.module("../../positions/livePositionByTicket.js", {
  namedExports: {
    ...realPos,
    findLivePositionByTicket: async () => (S.pos ? { ok: true, row: S.pos } : { ok: false, reason: "NOT_FOUND" }),
  },
});
const realPhaseB = await import("../phaseBConfig.js");
mock.module("../phaseBConfig.js", {
  namedExports: { ...realPhaseB, resolveLiveBrokerExecutionEnabledAsync: async () => S.master },
});
const realHalt = await import("../../safety/tradingHalt.js");
mock.module("../../safety/tradingHalt.js", {
  namedExports: { ...realHalt, venueTradingVerdict: async () => S.venue },
});
const realArming = await import("../liveArming.js");
mock.module("../liveArming.js", {
  namedExports: { ...realArming, getMyArming: async () => S.arming },
});
const realConn = await import("../../brokerHub/connections.js");
mock.module("../../brokerHub/connections.js", {
  namedExports: { ...realConn, getUserActiveConnection: async () => S.bridge },
});
const realOpen = await import("../../positions/openPositions.js");
mock.module("../../positions/openPositions.js", {
  namedExports: { ...realOpen, selectLiveOpenPositions: async () => S.openPositions },
});

const {
  db, arxLiveTestCyclesTable, arxLiveCommandsTable, liveTradingAuditTable,
  userMasterLiveAccessTable, usersTable,
} = await import("@workspace/db");
const { eq, inArray, sql, like } = await import("drizzle-orm");
const C = await import("../liveTestCycle.js");
const { withCompetingWrite } = await import("./competingWrite.js");

const EMAIL = `qa-ltc-lifecycle-${process.pid}@arx.invalid`;
let U = 0; // real user (master-live access row has an FK)
const OTHER = 881_000_000 + (process.pid % 100_000);
let seq = 0;

async function cycle(over: Partial<typeof arxLiveTestCyclesTable.$inferInsert> = {}) {
  const cycleId = `lvtc_qa_lc_${process.pid}_${++seq}`;
  const [row] = await db.insert(arxLiveTestCyclesTable).values({
    cycleId, userId: U, status: "OPEN_FILLED", symbol: "EURUSD", side: "BUY",
    requestedVolume: 0.01, stopLoss: 1.05, openCommandId: `qa-ltc-open-${cycleId}`,
    openBrokerTicket: `7${seq}${process.pid}`, openFillPrice: 1.1,
    brokerOpenAt: new Date(), holdSeconds: 0, ...over,
  }).returning();
  return row!;
}
async function command(commandId: string, over: Partial<typeof arxLiveCommandsTable.$inferInsert> = {}) {
  await db.insert(arxLiveCommandsTable).values({
    commandId, userId: U, commandType: "PLACE_LIVE_MARKET_ORDER", status: "SENT_TO_MT5_LIVE",
    symbol: "EURUSD", side: "BUY", orderType: "MARKET_BUY", requestedVolume: 0.01, ...over,
  });
}
async function reload(cycleId: string) {
  const [r] = await db.select().from(arxLiveTestCyclesTable).where(eq(arxLiveTestCyclesTable.cycleId, cycleId));
  return r!;
}
async function audits(eventType: string) {
  return db.select().from(liveTradingAuditTable)
    .where(sql`${liveTradingAuditTable.eventType} = ${eventType} and ${liveTradingAuditTable.metadata} ->> 'userId' = ${String(U)}`);
}
async function clean() {
  await db.delete(arxLiveTestCyclesTable).where(inArray(arxLiveTestCyclesTable.userId, [U, OTHER]));
  await db.delete(arxLiveCommandsTable).where(like(arxLiveCommandsTable.commandId, `qa-ltc-%-${process.pid}-%`));
  await db.delete(arxLiveCommandsTable).where(like(arxLiveCommandsTable.commandId, `qa-ltc-open-lvtc_qa_lc_${process.pid}_%`));
  await db.delete(arxLiveCommandsTable).where(like(arxLiveCommandsTable.commandId, `qa-ltc-close-lvtc_qa_lc_${process.pid}_%`));
  await db.delete(liveTradingAuditTable).where(sql`${liveTradingAuditTable.metadata} ->> 'userId' in (${String(U)}, ${String(OTHER)})`);
}

before(async () => {
  await db.delete(usersTable).where(eq(usersTable.email, EMAIL));
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "QA live test cycle", role: "USER", isSystemUser: true })
    .returning({ id: usersTable.id });
  U = u!.id;
  await db.insert(userMasterLiveAccessTable).values({ userId: U, approvedForMasterLive: true });
});
beforeEach(async () => {
  Object.assign(S, {
    calls: [], draft: null, closeDraft: null, confirm: null, dispatch: { ok: true }, nextCommandId: "",
    cancelled: [], pos: null, master: true, venue: { allowed: true, reasons: [] },
    arming: { isArmed: true, armedAt: new Date("2026-12-08T00:00:00Z"), killSwitchEngaged: false, killSwitchReason: null },
    bridge: goodBridge(), openPositions: [],
  });
  await clean();
});
after(async () => {
  await clean();
  await db.delete(userMasterLiveAccessTable).where(eq(userMasterLiveAccessTable.userId, U));
  await db.delete(usersTable).where(eq(usersTable.id, U));
});

const failing = (r: { checks: Array<{ key: string; ok: boolean }> }) => r.checks.filter((c) => !c.ok).map((c) => c.key).sort();

// ---------------------------------------------------------------- precheck

test("precheck: every check passes when the bridge, arming, venue, switch and access are all in order", async () => {
  const r = await C.runPrecheck(U);
  assert.deepEqual(failing(r), []);
  assert.equal(r.ok, true);
  assert.equal(r.masterSwitchEnabled, true);
  assert.equal(r.cycleInProgress, null);
  assert.equal(r.checks.length, 14);
});

test("precheck: nothing configured fails closed on every bridge, arming and access check", async () => {
  S.master = false;
  S.venue = { allowed: false, reasons: ["venue halted", "stop held"] };
  S.arming = null;
  S.bridge = null;
  const r = await C.runPrecheck(OTHER); // no master-live access row
  assert.equal(r.ok, false);
  assert.deepEqual(failing(r), [
    "approved_for_master_live", "bridge_heartbeat_fresh", "ea_account_type_live", "ea_algo_trading_allowed",
    "ea_enable_live_execution", "ea_read_only_off", "ea_terminal_connected", "live_venue_allows_entries",
    "master_switch_on", "user_armed_for_live",
  ]);
  const by = Object.fromEntries(r.checks.map((c) => [c.key, c.detail]));
  assert.equal(by.bridge_heartbeat_fresh, "no MT5 bridge configured");
  assert.equal(by.live_venue_allows_entries, "venue halted stop held");
  assert.match(by.ea_account_type_live!, /accountType=\? \(must be live\/real\)/);
});

test("precheck: a stale heartbeat, a severe clock drift, a demo account and an engaged kill switch each block", async () => {
  S.bridge = { ...goodBridge(), lastHeartbeat: new Date(Date.now() - 10 * 60_000), clockDriftSeverity: "severe", clockDriftSeconds: 42.5, accountType: "demo" };
  S.arming = { isArmed: true, armedAt: new Date(), killSwitchEngaged: true, killSwitchReason: "operator stop" };
  const r = await C.runPrecheck(U);
  assert.deepEqual(failing(r), ["bridge_heartbeat_fresh", "ea_account_type_live", "ea_clock_drift_ok", "kill_switch_released"]);
  const by = Object.fromEntries(r.checks.map((c) => [c.key, c.detail]));
  assert.match(by.ea_clock_drift_ok!, /42\.5s/);
  assert.equal(by.kill_switch_released, "kill switch engaged: operator stop");
});

test("precheck: an EA that never reported ReadOnlyMode is treated as read-only, never permissive", async () => {
  S.bridge = { ...goodBridge(), capabilities: { eaInputs: { enableLiveExecution: true, algoTradingAllowed: true, terminalConnected: true } } };
  const r = await C.runPrecheck(U);
  assert.deepEqual(failing(r), ["ea_read_only_off"]);
});

test("precheck: an open EURUSD position and an open cycle both block", async () => {
  S.openPositions = [{ id: 1 }];
  const open = await cycle({ status: "OPEN_DISPATCHED" });
  const r = await C.runPrecheck(U);
  assert.deepEqual(failing(r), ["no_cycle_in_progress", "no_existing_eurusd_position"]);
  assert.equal(r.cycleInProgress?.cycleId, open.cycleId);
});

test("precheck: a terminal cycle does not count as in progress", async () => {
  for (const status of ["COMPLETED", "OPEN_REJECTED", "CLOSE_FAILED_MANUAL_REQUIRED", "DRY_RUN_BLOCKED"]) {
    await cycle({ status });
  }
  const r = await C.runPrecheck(U);
  assert.equal(r.cycleInProgress, null);
  assert.equal(r.ok, true);
});

// ---------------------------------------------------------------- preview

test("preview: a blocked precheck never drafts and records the preview", async () => {
  S.master = false;
  const r = await C.previewCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.preflight, { ok: false, reason: "PRECHECK_BLOCKED", detail: "skipped — precheck failed" });
  assert.deepEqual(S.calls, []);
  const [a] = await audits("LIVE_TEST_CYCLE_PREVIEW");
  assert.match(a!.message, /precheck=BLOCKED preflight=BLOCKED:PRECHECK_BLOCKED/);
});

test("preview: a passing preflight drafts once, cancels that draft at once and never confirms or dispatches", async () => {
  S.nextCommandId = `qa-ltc-preview-${process.pid}-1`;
  const r = await C.previewCycle({ userId: U, side: "SELL", stopLoss: 1.2 });
  assert.equal(r.ok, true);
  assert.equal(r.cancelledDraftId, S.cancelled[0]);
  assert.deepEqual(S.cancelled, [`qa-ltc-preview-${process.pid}-1`]);
  assert.deepEqual(S.calls, ["draft:ENTRY:LIVE_TEST_CYCLE_PREVIEW"]);
  const [a] = await audits("LIVE_TEST_CYCLE_PREVIEW");
  assert.match(a!.message, /precheck=PASS preflight=PASS/);
});

test("preview: a preflight refusal is reported with its reason and nothing is cancelled", async () => {
  S.draft = { ok: false, reason: "SPREAD_TOO_WIDE", detail: "3.1 pips" };
  const r = await C.previewCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(r.ok, false);
  assert.deepEqual(r.preflight, { ok: false, reason: "SPREAD_TOO_WIDE", detail: "3.1 pips" });
  assert.deepEqual(S.cancelled, []);
});

// ---------------------------------------------------------------- start

test("start: refused while a cycle is open, and when the precheck fails", async () => {
  const open = await cycle({ status: "OPEN_FILLED" });
  const a = await C.startCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(a.reason, "LIVE_TEST_CYCLE_IN_PROGRESS");
  assert.match(a.detail!, new RegExp(open.cycleId));
  await db.delete(arxLiveTestCyclesTable).where(eq(arxLiveTestCyclesTable.cycleId, open.cycleId));

  S.arming = { isArmed: false, killSwitchEngaged: false };
  const b = await C.startCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(b.reason, "PRECHECK_BLOCKED");
  assert.equal(b.detail, "user_armed_for_live");
  assert.deepEqual(S.calls, []);
});

test("start: a preflight refusal ends the cycle OPEN_REJECTED at PREFLIGHT, with the hold stored", async () => {
  S.draft = { ok: false, reason: "SL_TOO_TIGHT", detail: "min 10 pips" };
  const r = await C.startCycle({ userId: U, side: "BUY", stopLoss: 1.05, holdMinutes: 25 });
  assert.equal(r.ok, false);
  assert.equal(r.cycle?.status, "OPEN_REJECTED");
  assert.equal(r.cycle?.blockGate, "PREFLIGHT");
  assert.equal(r.cycle?.blockReason, "SL_TOO_TIGHT: min 10 pips");
  assert.equal(r.cycle?.holdSeconds, 1500);
  assert.equal((await audits("LIVE_TEST_CYCLE_STARTED")).length, 1);
  assert.equal((await audits("LIVE_TEST_CYCLE_OPEN_REJECTED")).length, 1);
});

test("start: a confirm refusal ends the cycle OPEN_REJECTED at CONFIRM with the open command kept", async () => {
  S.confirm = { ok: false, reason: "STATE_CHANGED" };
  S.nextCommandId = `qa-ltc-start-${process.pid}-c`;
  const r = await C.startCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(r.cycle?.status, "OPEN_REJECTED");
  assert.equal(r.cycle?.blockGate, "CONFIRM");
  assert.equal(r.cycle?.openCommandId, `qa-ltc-start-${process.pid}-c`);
  assert.ok(!S.calls.some((c) => c.startsWith("dispatch:")));
});

test("start: a BLOCKED dispatch stores the primary gate and every block reason", async () => {
  S.dispatch = { ok: false, primaryReason: "KILL_SWITCH", blockReasons: ["KILL_SWITCH", "VENUE_HALT"] };
  const r = await C.startCycle({ userId: U, side: "SELL", stopLoss: 1.2 });
  assert.equal(r.reason, "LIVE_BLOCKED");
  assert.equal(r.detail, "KILL_SWITCH");
  assert.equal(r.cycle?.status, "OPEN_REJECTED");
  assert.equal(r.cycle?.blockReason, "KILL_SWITCH,VENUE_HALT");
  assert.deepEqual(r.cycle?.dispatchGateSnapshot, { decision: "BLOCKED", primaryReason: "KILL_SWITCH", blockReasons: ["KILL_SWITCH", "VENUE_HALT"] });
  assert.equal((await audits("LIVE_TEST_CYCLE_OPEN_BLOCKED")).length, 1);
});

test("start: a passing dispatch leaves the cycle OPEN_DISPATCHED, queued at the command's send time", async () => {
  const id = `qa-ltc-start-${process.pid}-ok`;
  const sentAt = new Date(Date.now() - 1_500);
  await command(id, { sentToMt5At: sentAt });
  S.nextCommandId = id;
  const r = await C.startCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(r.ok, true);
  assert.equal(r.cycle?.status, "OPEN_DISPATCHED");
  assert.equal(r.cycle?.openCommandId, id);
  assert.equal(r.cycle?.openQueuedAt?.getTime(), sentAt.getTime());
  assert.deepEqual(r.cycle?.dispatchGateSnapshot, { decision: "PASS" });
  assert.deepEqual(S.calls, ["draft:ENTRY:LIVE_TEST_CYCLE", `confirm:${id}`, `dispatch:${id}`]);
  // a second start while it is open is refused
  const again = await C.startCycle({ userId: U, side: "BUY", stopLoss: 1.05 });
  assert.equal(again.reason, "LIVE_TEST_CYCLE_IN_PROGRESS");
});

// ---------------------------------------------------------------- open leg

test("advance: an open fill records the broker facts and, with no hold, queues the close in the same call", async () => {
  const c = await cycle({ status: "OPEN_DISPATCHED", openBrokerTicket: null, openFillPrice: null, brokerOpenAt: null });
  const picked = new Date(Date.now() - 4_000);
  const filled = new Date(Date.now() - 3_000);
  await command(c.openCommandId!, { status: "LIVE_FILLED", pickedByEaAt: picked, filledAt: filled, brokerTicket: "555001", fillPrice: 1.1012, mt5Retcode: 10009 });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "CLOSE_DISPATCHED");
  assert.equal(r?.openBrokerTicket, "555001");
  assert.equal(r?.openFillPrice, 1.1012);
  assert.equal(r?.brokerOpenAt?.getTime(), filled.getTime());
  assert.equal(r?.eaPickedOpenAt?.getTime(), picked.getTime());
  assert.ok(S.calls.includes("draft:OPS:LIVE_TEST_CYCLE_AUTO_CLOSE"));
  assert.equal((await audits("LIVE_TEST_CYCLE_CLOSE_DISPATCHED")).length, 1);
});

test("advance: a rejected open ends OPEN_REJECTED with the broker's reason; a pending open only records the pickup", async () => {
  const c = await cycle({ status: "OPEN_DISPATCHED", openBrokerTicket: null, brokerOpenAt: null });
  await command(c.openCommandId!, { status: "LIVE_REJECTED", mt5Retcode: 10019, brokerMessage: "No money" });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "OPEN_REJECTED");
  assert.equal(r?.openRejectionReason, "No money");
  assert.equal(r?.openMt5Retcode, 10019);

  const d = await cycle({ status: "OPEN_DISPATCHED", userId: OTHER, openBrokerTicket: null, brokerOpenAt: null });
  const picked = new Date(Date.now() - 1_000);
  await command(d.openCommandId!, { userId: OTHER, pickedByEaAt: picked });
  const p = await C.advanceCycle({ userId: OTHER, cycleId: d.cycleId });
  assert.equal(p?.status, "OPEN_DISPATCHED");
  assert.equal(p?.eaPickedOpenAt?.getTime(), picked.getTime());
});

test("advance: another user's cycle id is not found; a terminal cycle is returned untouched", async () => {
  const c = await cycle({ status: "COMPLETED" });
  assert.equal(await C.advanceCycle({ userId: OTHER, cycleId: c.cycleId }), null);
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "COMPLETED");
  assert.deepEqual(S.calls, []);
});

// ---------------------------------------------------------------- close leg

test("close leg: a refused close draft, a refused confirm and a BLOCKED dispatch each lock for manual review", async () => {
  S.closeDraft = { ok: false, reason: "NO_POSITION", detail: "ticket gone" };
  const a = await cycle();
  assert.equal((await C.advanceCycle({ userId: U, cycleId: a.cycleId }))?.closeRejectionReason, "NO_POSITION: ticket gone");
  S.closeDraft = null;

  await clean();
  S.confirm = { ok: false, reason: "EXPIRED" };
  const b = await cycle();
  const rb = await C.advanceCycle({ userId: U, cycleId: b.cycleId });
  assert.equal(rb?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(rb?.closeRejectionReason, "confirm_failed:EXPIRED");
  assert.ok(rb?.closeCommandId);
  S.confirm = null;

  await clean();
  S.dispatch = { ok: false, primaryReason: "BRIDGE_STALE" };
  const c = await cycle();
  const rc = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(rc?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(rc?.closeRejectionReason, "BRIDGE_STALE");
  const [crit] = await audits("LIVE_TEST_CYCLE_CLOSE_BLOCKED");
  assert.equal(crit?.severity, "CRITICAL");
});

async function closeDispatched(close: Partial<typeof arxLiveCommandsTable.$inferInsert>, over: Partial<typeof arxLiveTestCyclesTable.$inferInsert> = {}) {
  const c = await cycle({ status: "CLOSE_DISPATCHED", ...over });
  const closeId = `qa-ltc-close-${c.cycleId}`;
  await command(closeId, { commandType: "CLOSE_LIVE_POSITION", orderType: "MARKET_SELL", side: "SELL", ...close });
  await db.update(arxLiveTestCyclesTable).set({ closeCommandId: closeId }).where(eq(arxLiveTestCyclesTable.cycleId, c.cycleId));
  return c;
}

test("completion: a confirmed close books the realised P/L from broker sizing and the EA version", async () => {
  const closedAt = new Date(Date.now() - 2_000);
  const filled = new Date(Date.now() - 2_500);
  const c = await closeDispatched({ status: "LIVE_FILLED", fillPrice: 1.1010, filledAt: filled, mt5Retcode: 10009, pickedByEaAt: new Date(Date.now() - 3_000) }, { openFillPrice: 1.1 });
  S.pos = { closedAt, lastSyncedAt: closedAt };
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "COMPLETED");
  assert.equal(r?.pnlStatus, "COMPUTED");
  // BUY 0.01 lot EURUSD, 1.1000 → 1.1010, standard lot 100 000, USD account: +$1.00
  assert.ok(Math.abs(Number(r?.realizedPlUsd) - 1) < 1e-9, String(r?.realizedPlUsd));
  assert.equal(r?.reportedEaVersion, "1.36");
  assert.equal(r?.positionRemovedAt?.getTime(), closedAt.getTime());
  assert.equal(r?.brokerCloseAt?.getTime(), filled.getTime());
  assert.ok(r?.eaPickedCloseAt);
  assert.equal((await audits("LIVE_TEST_CYCLE_COMPLETED")).length, 1);
  assert.equal((await audits("LIVE_TEST_CYCLE_PNL_UNKNOWN")).length, 0);
});

test("completion: a close with no fill price completes with P/L UNKNOWN and a warning, never a guessed figure", async () => {
  const closedAt = new Date(Date.now() - 1_000);
  const c = await closeDispatched({ status: "LIVE_FILLED", fillPrice: null, mt5Retcode: 10009 });
  S.pos = { closedAt, lastSyncedAt: closedAt };
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "COMPLETED");
  assert.equal(r?.pnlStatus, "UNKNOWN");
  assert.equal(r?.realizedPlUsd, null);
  assert.ok(r?.dataQualityFlag);
  assert.equal((await audits("LIVE_TEST_CYCLE_PNL_UNKNOWN")).length, 1);
});

test("completion: a success status with an error reason is a phantom close, held for manual review", async () => {
  const c = await closeDispatched({ status: "LIVE_FILLED", mt5Retcode: 10009, rejectionReason: "POSITION_NOT_FOUND" });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(r?.closeRejectionReason, "POSITION_NOT_FOUND");
  assert.equal((await audits("LIVE_TEST_CYCLE_CLOSE_PHANTOM")).length, 1);
});

test("completion: a success status before the position sync stamps closedAt stays pending", async () => {
  const c = await closeDispatched({ status: "LIVE_FILLED", fillPrice: 1.101, mt5Retcode: 10009 });
  S.pos = { closedAt: null, lastSyncedAt: new Date() };
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "CLOSE_DISPATCHED");
  assert.equal(r?.completedAt, null);
});

test("completion: a rejected close locks for manual review with a CRITICAL audit", async () => {
  const c = await closeDispatched({ status: "LIVE_FAILED", mt5Retcode: 10006, brokerMessage: "Request rejected" });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(r?.closeRejectionReason, "Request rejected");
  assert.equal(r?.closeMt5Retcode, 10006);
  const [a] = await audits("LIVE_TEST_CYCLE_CLOSE_REJECTED");
  assert.equal(a?.severity, "CRITICAL");
});

// ---------------------------------------------------------------- reads + resolve

test("reads: the current cycle is the newest one and is advanced; by-id is scoped to its owner", async () => {
  assert.equal(await C.getCurrentCycle(U), null);
  await cycle({ status: "COMPLETED" });
  const newest = await cycle({ status: "OPEN_DISPATCHED", openBrokerTicket: null, brokerOpenAt: null });
  await command(newest.openCommandId!, { status: "LIVE_BLOCKED", rejectionReason: "KILL_SWITCH" });
  const cur = await C.getCurrentCycle(U);
  assert.equal(cur?.cycleId, newest.cycleId);
  assert.equal(cur?.status, "OPEN_REJECTED");
  assert.equal((await C.getCurrentCycle(U))?.status, "OPEN_REJECTED", "a terminal newest cycle is returned as is");
  assert.equal(await C.getCycleById({ userId: OTHER, cycleId: newest.cycleId }), null);
  assert.equal((await C.getCycleById({ userId: U, cycleId: newest.cycleId }))?.status, "OPEN_REJECTED");
});

test("resolve: an open cycle is locked for manual review; a terminal one keeps its status; unknown is refused", async () => {
  const open = await cycle({ status: "OPEN_FILLED" });
  const r = await C.manualResolveCycle({ userId: U, cycleId: open.cycleId, note: "closed by hand at broker" });
  assert.equal(r.ok, true);
  assert.equal(r.ok && r.cycle.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(r.ok && r.cycle.manualResolveNote, "closed by hand at broker");

  const done = await cycle({ status: "COMPLETED" });
  const d = await C.manualResolveCycle({ userId: U, cycleId: done.cycleId, note: "ack" });
  assert.equal(d.ok && d.cycle.status, "COMPLETED");
  assert.ok(d.ok && d.cycle.manualResolvedAt);

  assert.deepEqual(await C.manualResolveCycle({ userId: OTHER, cycleId: done.cycleId, note: "x" }), { ok: false, reason: "CYCLE_NOT_FOUND" });
  assert.equal((await audits("LIVE_TEST_CYCLE_MANUAL_RESOLVE")).length, 2);
});

test("an open fill with no broker ticket is handed to an operator, never left holding the cycle", async () => {
  const c = await cycle({ status: "OPEN_DISPATCHED", openBrokerTicket: null, openFillPrice: null, brokerOpenAt: null });
  await command(c.openCommandId!, { status: "LIVE_FILLED", brokerTicket: null, fillPrice: 1.1, filledAt: new Date(), mt5Retcode: 10009 });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.status, "CLOSE_FAILED_MANUAL_REQUIRED");
  assert.equal(r?.closeRejectionReason, "OPEN_FILLED_WITHOUT_BROKER_TICKET");
  assert.deepEqual(S.calls, [], "no close is drafted without a ticket");
  const [a] = await audits("LIVE_TEST_CYCLE_OPEN_TICKET_MISSING");
  assert.equal(a?.severity, "CRITICAL");
  // the single-flight slot is free again
  assert.equal((await C.runPrecheck(U)).cycleInProgress, null);
});

test("a filled cycle with no ticket takes one the open command gained since, and queues its close", async () => {
  const c = await cycle({ status: "OPEN_FILLED", openBrokerTicket: null });
  await command(c.openCommandId!, { status: "LIVE_FILLED", brokerTicket: "777001", fillPrice: 1.1, filledAt: new Date() });
  const r = await C.advanceCycle({ userId: U, cycleId: c.cycleId });
  assert.equal(r?.openBrokerTicket, "777001");
  assert.equal(r?.status, "CLOSE_DISPATCHED");
  assert.equal(S.calls.filter((x) => x.startsWith("draft:OPS")).length, 1);
});

test("an operator resolve racing a completion never turns the completed cycle back into a failure", async () => {
  const c = await cycle({ status: "CLOSE_DISPATCHED" });
  const r = await withCompetingWrite(
    "update arx_live_test_cycles set status = 'COMPLETED' where cycle_id = $1", [c.cycleId],
    () => C.manualResolveCycle({ userId: U, cycleId: c.cycleId, note: "checked at broker" }),
  );
  assert.equal(r.ok, true);
  const f = await reload(c.cycleId);
  assert.equal(f.status, "COMPLETED");
  assert.equal(f.manualResolveNote, "checked at broker");
  const [a] = await audits("LIVE_TEST_CYCLE_MANUAL_RESOLVE");
  assert.equal((a?.metadata as Record<string, unknown>).previousStatus, "COMPLETED");
});
