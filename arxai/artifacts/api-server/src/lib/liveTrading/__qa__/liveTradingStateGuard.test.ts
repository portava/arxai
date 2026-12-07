// Legacy micro-live state machine and placement guard on a real database.
// No broker is touched: the guard rejects every order by construction.
//
// Pins: the state row is created fail-closed; arming needs the exact phrase,
// MICRO_LIVE, an eligible readiness and a released kill switch; only an ADMIN or
// OWNER can reset the kill switch, with no unacknowledged critical alerts, an
// eligible readiness and a real reason; every guarded order names each failed
// check, always ends on BROKER_PLACEMENT_LAYER_NOT_IMPLEMENTED, and consumes its
// approval so a retry is refused as a duplicate.
//
// The suite takes the singleton live_trading_state row for itself and puts the
// previous rows back afterwards.
//
// Run: pnpm --filter @workspace/api-server run test:live-trading-state-guard

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { liveTradingStateTable, liveTradeApprovalsTable } from "@workspace/db/schema";
import { arm, disarm, engageKill, getState, resetKill, type ArmArgs } from "../state.js";
import { generateApproval, placeLiveOrderGuarded, type GenerateApprovalArgs, type PlaceLiveOrderArgs } from "../guard.js";
import { MICRO_LIVE_LIMITS } from "../limits.js";

let saved: Array<typeof liveTradingStateTable.$inferSelect> = [];
const approvals: string[] = [];

async function resetSequence(): Promise<void> {
  await db.execute(sql`select setval(pg_get_serial_sequence('live_trading_state', 'id'), coalesce((select max(id) from live_trading_state), 0) + 1, false)`);
}

before(async () => {
  saved = await db.select().from(liveTradingStateTable);
  await db.delete(liveTradingStateTable);
  // The module writes to row 1; make the row it creates be row 1.
  await db.execute(sql`select setval(pg_get_serial_sequence('live_trading_state', 'id'), 1, false)`);
});
after(async () => {
  if (approvals.length) await db.delete(liveTradeApprovalsTable).where(inArray(liveTradeApprovalsTable.approvalId, approvals));
  await db.delete(liveTradingStateTable);
  if (saved.length) await db.insert(liveTradingStateTable).values(saved);
  await resetSequence();
});

const armArgs = (o: Partial<ArmArgs> = {}): ArmArgs => ({
  confirmationPhrase: MICRO_LIVE_LIMITS.CONFIRMATION_PHRASE, mode: "MICRO_LIVE", actorRole: "ADMIN",
  actorSession: "qa", readinessSnapshot: { qa: true }, readinessEligible: true, ...o,
});
const card = (o: Partial<GenerateApprovalArgs> = {}): GenerateApprovalArgs => ({
  symbol: "EURUSD", direction: "BUY", entry: 1.1, stopLoss: 1.09, takeProfit: 1.12, lotSize: 0.01,
  riskAmount: 1, riskPercent: 0.1, confidenceScore: 80, riskScore: 20, reasonForTrade: "qa",
  invalidationReason: "qa", maxLossIfWrong: 1, actorRole: "ADMIN", ...o,
});
const order = (approvalId: string, idempotencyKey: string, o: Partial<PlaceLiveOrderArgs> = {}): PlaceLiveOrderArgs => ({
  approvalId, idempotencyKey, actorRole: "ADMIN", brokerHealthy: true, spreadPips: 1,
  symbolAllowlisted: true, openLivePositions: 0, ...o,
});
async function newCard(o: Partial<GenerateApprovalArgs> = {}) {
  const c = await generateApproval(card(o));
  approvals.push(c.approvalId);
  return c;
}

test("the state row is created fail-closed on first read", async () => {
  const s = await getState();
  assert.equal(s.id, 1);
  assert.deepEqual([s.mode, s.armed, s.killSwitchActive, s.emergencyStopActive], ["READ_ONLY", false, true, true]);
  assert.equal((await db.select().from(liveTradingStateTable)).length, 1, "a second read does not create another row");
  await getState();
  assert.equal((await db.select().from(liveTradingStateTable)).length, 1);
});

test("arming is refused for a wrong phrase, a wrong mode, an ineligible readiness, or an engaged kill switch", async () => {
  assert.equal((await arm(armArgs({ confirmationPhrase: "yes" }))).reason, "CONFIRMATION_PHRASE_MISMATCH");
  assert.equal((await arm(armArgs({ mode: "LIVE" as unknown as "MICRO_LIVE" }))).reason, "ONLY_MICRO_LIVE_ALLOWED");
  assert.equal((await arm(armArgs({ readinessEligible: false }))).reason, "READINESS_NOT_ELIGIBLE");
  const killed = await arm(armArgs());
  assert.deepEqual([killed.ok, killed.reason, killed.state.armed], [false, "KILL_SWITCH_ACTIVE", false]);
});

test("only an admin or owner can reset the kill switch, and only with clean alerts, eligible readiness and a reason", async () => {
  const base = { actorRole: "ADMIN", reason: "QA reviewed and cleared", readinessEligible: true, unackCriticalCount: 0 };
  assert.equal((await resetKill({ ...base, actorRole: "TRADER" })).reason, "ADMIN_REQUIRED");
  assert.equal((await resetKill({ ...base, unackCriticalCount: 1 })).reason, "UNACK_CRITICAL_ALERTS_PRESENT");
  assert.equal((await resetKill({ ...base, readinessEligible: false })).reason, "READINESS_NOT_ELIGIBLE");
  assert.equal((await resetKill({ ...base, reason: "  short  " })).reason, "REASON_REQUIRED_MIN_8_CHARS");
  assert.equal((await getState()).killSwitchActive, true, "nothing changed on a refusal");
  const ok = await resetKill({ ...base, actorRole: "OWNER" });
  assert.deepEqual([ok.ok, ok.state.killSwitchActive, ok.state.emergencyStopActive, ok.state.mode, ok.state.killSwitchReason], [true, false, false, "READ_ONLY", null]);
});

test("arm → disarm → kill: each transition is stored", async () => {
  await db.update(liveTradingStateTable).set({ liveTradesSession: 4 }).where(eq(liveTradingStateTable.id, 1));
  const armed = await arm(armArgs());
  assert.deepEqual([armed.ok, armed.reason, armed.state.mode, armed.state.armed, armed.state.liveTradesSession], [true, "ARMED", "MICRO_LIVE", true, 0]);
  assert.equal(armed.state.lastReadinessEligible, true);
  assert.deepEqual(armed.state.lastReadinessSnapshot, { qa: true });

  const off = await disarm({ actorRole: "ADMIN", reason: "qa" });
  assert.deepEqual([off.mode, off.armed, off.disarmedBy], ["PAPER_ONLY", false, "ADMIN"]);

  await arm(armArgs());
  const locked = await engageKill({ actorRole: "ADMIN", reason: "qa emergency" });
  assert.deepEqual(
    [locked.mode, locked.armed, locked.killSwitchActive, locked.emergencyStopActive, locked.killSwitchReason, locked.killSwitchBy],
    ["LIVE_LOCKED", false, true, true, "qa emergency", "ADMIN"],
  );
});

test("a trade card is stored PENDING with a short expiry", async () => {
  const before = Date.now();
  const c = await newCard();
  assert.match(c.approvalId, /^lapp_/);
  assert.match(c.idempotencyKey, /^idem_/);
  const ttl = c.expiresAt.getTime() - before;
  assert.ok(ttl > 0 && ttl <= MICRO_LIVE_LIMITS.APPROVAL_TTL_SECONDS * 1000 + 1000);
  const [row] = await db.select().from(liveTradeApprovalsTable).where(eq(liveTradeApprovalsTable.approvalId, c.approvalId));
  assert.deepEqual([row!.status, row!.symbol, row!.direction, row!.lotSize], ["PENDING", "EURUSD", "BUY", 0.01]);
});

test("the guard names every failed check, always rejects, and consumes the card so a retry is a duplicate", async () => {
  const c = await newCard({ lotSize: 0.5, riskPercent: 1, confidenceScore: 10, stopLoss: 0, takeProfit: 0 });
  const r = await placeLiveOrderGuarded(order(c.approvalId, "idem_wrong", { brokerHealthy: false, symbolAllowlisted: false, spreadPips: 9, openLivePositions: 1 }));
  assert.equal(r.status, "REJECTED");
  assert.equal(r.reason, "BROKER_PLACEMENT_LAYER_NOT_IMPLEMENTED");
  assert.match(r.auditEventId, /^lta_/);
  for (const k of [
    "MODE_NOT_MICRO_LIVE", "NOT_ARMED", "KILL_SWITCH_ACTIVE", "EMERGENCY_STOP_ACTIVE", "APPROVAL_NOT_APPROVED",
    "IDEMPOTENCY_MISMATCH", "LOT_SIZE_EXCEEDS_CAP", "RISK_PCT_EXCEEDS_CAP", "CONFIDENCE_BELOW_THRESHOLD",
    "MISSING_STOP_LOSS", "MISSING_TAKE_PROFIT", "READINESS_NOT_ELIGIBLE", "BROKER_UNHEALTHY", "SYMBOL_NOT_ALLOWLISTED",
    "SPREAD_TOO_HIGH", "OPEN_POSITION_LIMIT_REACHED",
  ]) assert.ok(r.failedChecks.includes(k), k);
  assert.equal(r.failedChecks.at(-1), "BROKER_PLACEMENT_LAYER_NOT_IMPLEMENTED");

  const [row] = await db.select().from(liveTradeApprovalsTable).where(eq(liveTradeApprovalsTable.approvalId, c.approvalId));
  assert.equal(row!.status, "BLOCKED");
  assert.ok(row!.consumedAt);
  assert.deepEqual((row!.consumedResult as { failedChecks: string[] }).failedChecks, r.failedChecks);

  const again = await placeLiveOrderGuarded(order(c.approvalId, c.idempotencyKey));
  assert.ok(again.failedChecks.includes("DUPLICATE_ORDER_PREVENTED"));
  assert.equal(again.failedChecks.includes("IDEMPOTENCY_MISMATCH"), false);
});

test("even a clean, approved card on an armed account is rejected; expiry and account limits are named", async () => {
  await resetKill({ actorRole: "ADMIN", reason: "QA reviewed and cleared", readinessEligible: true, unackCriticalCount: 0 });
  await arm(armArgs());
  await db.update(liveTradingStateTable).set({
    liveTradesToday: MICRO_LIVE_LIMITS.MAX_LIVE_TRADES_PER_DAY, liveTradesSession: MICRO_LIVE_LIMITS.MAX_LIVE_TRADES_PER_SESSION,
    dailyLossPct: MICRO_LIVE_LIMITS.MAX_DAILY_LOSS_PCT, weeklyLossPct: MICRO_LIVE_LIMITS.MAX_WEEKLY_LOSS_PCT,
    consecutiveLiveLosses: MICRO_LIVE_LIMITS.MAX_CONSECUTIVE_LIVE_LOSSES,
  }).where(eq(liveTradingStateTable.id, 1));
  const c = await newCard();
  await db.update(liveTradeApprovalsTable).set({ status: "APPROVED", expiresAt: new Date(Date.now() - 1000) })
    .where(eq(liveTradeApprovalsTable.approvalId, c.approvalId));
  const r = await placeLiveOrderGuarded(order(c.approvalId, c.idempotencyKey));
  for (const k of ["MODE_NOT_MICRO_LIVE", "NOT_ARMED", "KILL_SWITCH_ACTIVE", "APPROVAL_NOT_APPROVED", "IDEMPOTENCY_MISMATCH", "LOT_SIZE_EXCEEDS_CAP"]) {
    assert.equal(r.failedChecks.includes(k), false, `${k} should pass here`);
  }
  for (const k of ["APPROVAL_EXPIRED", "DAILY_TRADE_LIMIT_REACHED", "SESSION_TRADE_LIMIT_REACHED", "DAILY_LOSS_LIMIT_BREACHED", "WEEKLY_LOSS_LIMIT_BREACHED", "CONSECUTIVE_LOSSES_LIMIT"]) {
    assert.ok(r.failedChecks.includes(k), k);
  }
  assert.equal(r.status, "REJECTED");
  assert.equal(r.failedChecks.at(-1), "BROKER_PLACEMENT_LAYER_NOT_IMPLEMENTED");

  const unknown = await placeLiveOrderGuarded(order("lapp_does_not_exist", "idem_x"));
  assert.ok(unknown.failedChecks.includes("APPROVAL_NOT_FOUND"));
});
