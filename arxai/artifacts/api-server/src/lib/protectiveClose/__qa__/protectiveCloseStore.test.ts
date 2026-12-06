// Protective auto-close on a real database: settings and the kill switch,
// activity status, reversal analysis from the position + exit plan, and the
// decision journal's cooldown. No broker; nothing is closed.
//
// Before: turning protection on while the kill switch was engaged left it off
// but stamped an opt-in time; a DELAYED exit plan could drive an
// AUTO_CLOSE_ELIGIBLE decision.
//
// Run: pnpm --filter @workspace/api-server run test:protective-close-store

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { db } from "@workspace/db";
import {
  livePositionsTable, protectiveAutoCloseSettingsTable, protectiveCloseDecisionsTable,
  tradeExitPlansTable, userActivityTable,
} from "@workspace/db/schema";
import { clearKillSwitch, engageKillSwitch, getEffectiveSettings, upsertSettings } from "../settings.js";
import { bumpActivity, getActivityStatus } from "../inactivity.js";
import { analyzeReversal } from "../reversalSignals.js";
import { decideProtectiveAction } from "../decide.js";
import { hasRecentAttempt, listRecentDecisions, recordDecision } from "../journal.js";

const A = 1_910_000_000 + (process.pid % 50_000) * 2;
const B = A + 1;
const USERS = [A, B];
let posId = 0;
let otherPosId = 0;

async function cleanup(): Promise<void> {
  await db.delete(protectiveCloseDecisionsTable).where(inArray(protectiveCloseDecisionsTable.userId, USERS));
  await db.delete(tradeExitPlansTable).where(inArray(tradeExitPlansTable.userId, USERS));
  await db.delete(livePositionsTable).where(inArray(livePositionsTable.userId, USERS));
  await db.delete(userActivityTable).where(inArray(userActivityTable.userId, USERS));
  await db.delete(protectiveAutoCloseSettingsTable).where(inArray(protectiveAutoCloseSettingsTable.userId, USERS));
}
before(async () => {
  await cleanup();
  const base = { symbol: "EURUSD", direction: "BUY", lotSize: 0.1, entryPrice: 1.1, stopLoss: 1.09, currentPrice: 1.0905, status: "OPEN" };
  const rows = await db.insert(livePositionsTable).values([
    { ...base, userId: A, brokerPositionId: `pc-${A}-a` },
    { ...base, userId: B, brokerPositionId: `pc-${A}-b` },
  ]).returning({ id: livePositionsTable.id });
  posId = rows[0]!.id;
  otherPosId = rows[1]!.id;
});
after(cleanup);

test("settings: off by default; the kill switch holds until cleared and stamps no false opt-in", async () => {
  const def = await getEffectiveSettings(A);
  assert.deepEqual([def.enabled, def.source, def.mode], [false, "default", "ALERT_ONLY"]);

  const on = await upsertSettings(A, { enabled: true, mode: "AUTO_IF_INACTIVE" });
  assert.equal(on.enabled, true);
  assert.ok(on.optInAt);
  const firstOptIn = on.optInAt;

  const killed = await engageKillSwitch(A);
  assert.deepEqual([killed.enabled, killed.killSwitchEngaged], [false, true]);
  assert.ok(killed.optOutAt);

  const retry = await upsertSettings(A, { enabled: true });
  assert.equal(retry.enabled, false, "the kill switch keeps it off");
  assert.equal(retry.optInAt, firstOptIn, "no opt-in recorded while killed (before: stamped now)");
  assert.equal(retry.mode, "AUTO_IF_INACTIVE", "other settings kept");

  await clearKillSwitch(A);
  const back = await upsertSettings(A, { enabled: true });
  assert.equal(back.enabled, true);
  assert.notEqual(back.optInAt, firstOptIn, "a real re-enable records a new opt-in");
  assert.equal((await getEffectiveSettings(B)).source, "default", "B untouched");
});

test("activity: unknown without a heartbeat, active after a ping, inactive past the threshold", async () => {
  assert.equal((await getActivityStatus(A, 15)).status, "UNKNOWN");
  await bumpActivity(A, ["app"]);
  assert.equal((await getActivityStatus(A, 15)).status, "ACTIVE");
  const old = new Date(Date.now() - 20 * 60_000);
  await db.update(userActivityTable).set({ lastActiveAt: old }).where(eq(userActivityTable.userId, A));
  const idle = await getActivityStatus(A, 15);
  assert.equal(idle.status, "INACTIVE");
  assert.ok(idle.inactiveDurationMs! >= 20 * 60_000 - 1000);
  await bumpActivity(A, ["trade"]);
  assert.equal((await getActivityStatus(A, 15)).status, "ACTIVE", "the most recent of the three heartbeats counts");
  await db.update(userActivityTable).set({ lastActiveAt: old, lastTradeInteractionAt: old }).where(eq(userActivityTable.userId, A));
});

test("reversal: only the owner's open position, signals from a live plan, stale plan → alert only", async () => {
  assert.equal((await analyzeReversal(A, "att_5")).dataStatus, "INSUFFICIENT", "attribution keys out of scope");
  assert.equal((await analyzeReversal(A, `lp_${otherPosId}`)).dataStatus, "INSUFFICIENT", "another trader's position");

  const bare = await analyzeReversal(A, `lp_${posId}`);
  assert.deepEqual([bare.dataStatus, bare.confidence, bare.signals.length], ["INCOMPLETE", "INSUFFICIENT_DATA", 0]);

  await db.insert(tradeExitPlansTable).values({
    userId: A, tradeKey: `lp_${posId}`, routingMode: "USER_OWNED_MT5", accountType: "demo", symbol: "EURUSD", side: "BUY",
    invalidationLevel: 1.09, recommendedAction: "CLOSE_NOW_PROMPT",
  });
  const live = await analyzeReversal(A, `lp_${posId}`);
  assert.deepEqual([live.dataStatus, live.confidence, live.strongCount], ["LIVE", "HIGH", 2]);
  assert.deepEqual(live.signals.map((s) => s.signal).sort(), ["exit_plan_close_now", "near_invalidation"]);

  const settings = await getEffectiveSettings(A);
  const activity = await getActivityStatus(A, settings.inactivityThresholdMin);
  const ctx = { userId: A, tradeKey: `lp_${posId}`, symbol: "EURUSD", settings, activity, attributionClear: true,
    paperOnlyLock: false, liveLocked: false, bridgeConnected: true, recentDuplicateClose: false, tradeIsOpen: true };
  assert.equal(decideProtectiveAction({ ...ctx, reversal: live }).decision, "AUTO_CLOSE_ELIGIBLE");

  await db.update(tradeExitPlansTable).set({ updatedAt: new Date(Date.now() - 10 * 60_000) })
    .where(eq(tradeExitPlansTable.userId, A));
  const stale = await analyzeReversal(A, `lp_${posId}`);
  assert.equal(stale.dataStatus, "DELAYED");
  assert.equal(decideProtectiveAction({ ...ctx, reversal: stale }).decision, "ALERT_ONLY", "before: AUTO_CLOSE_ELIGIBLE on a 10-minute-old plan");
});

test("journal: only a real close attempt starts the cooldown; reads stay per trader", async () => {
  const key = `lp_${posId}`;
  const decision = decideProtectiveAction({
    userId: A, tradeKey: key, symbol: "EURUSD", settings: await getEffectiveSettings(A),
    activity: await getActivityStatus(A, 15), reversal: await analyzeReversal(A, key),
    attributionClear: true, paperOnlyLock: false, liveLocked: false, bridgeConnected: true, recentDuplicateClose: false, tradeIsOpen: true,
  });
  assert.equal(decision.decision, "ALERT_ONLY");
  await recordDecision({ userId: A, tradeKey: key, symbol: "EURUSD", decision });
  assert.equal(await hasRecentAttempt(A, key, 30), false, "an alert does not start the cooldown");
  await recordDecision({ userId: A, tradeKey: key, symbol: "EURUSD", decision: { ...decision, decision: "AUTO_CLOSE_ELIGIBLE" } });
  assert.equal(await hasRecentAttempt(A, key, 30), true);
  assert.equal(await hasRecentAttempt(B, key, 30), false, "another trader's attempt is not B's");
  assert.equal((await listRecentDecisions(A)).length, 2);
  assert.equal((await listRecentDecisions(B)).length, 0);
});
