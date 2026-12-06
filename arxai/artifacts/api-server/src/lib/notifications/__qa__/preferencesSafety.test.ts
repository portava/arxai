// Notification preferences: a trader edits only their own switches, and the
// in-app switch never silences SAFETY or RISK alerts, on a real database.
//
// Before: POST /notifications/preferences spread the request body into the
// UPDATE, so `{ userId: B }` moved the caller's row onto trader B (B's reads
// then picked one of two rows, so the caller could switch B's alerts off), and
// `in_app_enabled=false` dropped every non-critical SAFETY / RISK alert even
// though safety alerts "cannot be disabled".
//
// Run: pnpm --filter @workspace/api-server run test:notification-preferences-safety

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { inArray, like } from "drizzle-orm";
import { db, notificationPreferencesTable, notificationsTable } from "@workspace/db";
import { editablePreferences, getPreferences, notify, setPreferences } from "../service.js";

const A = 1_900_000_000 + (process.pid % 50_000) * 2;
const B = A + 1;
const KEY = `qa-pref-safety-${process.pid}`;

async function cleanup(): Promise<void> {
  await db.delete(notificationsTable).where(like(notificationsTable.dedupeKey, `%${KEY}%`));
  await db.delete(notificationPreferencesTable).where(inArray(notificationPreferencesTable.userId, [A, B]));
}
before(cleanup);
after(cleanup);

test("only the trader's own switches are taken from the body", () => {
  const picked = editablePreferences({
    id: 1, userId: 7, createdAt: "2020-01-01", updatedAt: "2020-01-01",
    safetyAlertsEnabled: false, criticalAlertsAlwaysOn: false,
    inAppEnabled: false, tradeAlertsEnabled: "no", minimumPushSeverity: "warning",
    digestFrequency: "HOURLY", quietHoursStart: "22:00", quietHoursEnd: "25:00",
  });
  assert.deepEqual(picked, { inAppEnabled: false, minimumPushSeverity: "warning", quietHoursStart: "22:00" });
  assert.deepEqual(editablePreferences(null), {});
  assert.deepEqual(editablePreferences({ quietHoursEnd: null }), { quietHoursEnd: null });
});

test("a body naming another trader cannot move or write their preferences", async () => {
  const bOwn = await getPreferences(B);
  const aOwn = await getPreferences(A);
  // The attack: the caller turns its own in-app switch off, then reassigns its
  // row to B. Before, B then had two rows and B's reads could pick the caller's.
  await setPreferences(A, { userId: B, inAppEnabled: false, safetyAlertsEnabled: false });
  const rowsA = await db.select().from(notificationPreferencesTable).where(inArray(notificationPreferencesTable.userId, [A]));
  const rowsB = await db.select().from(notificationPreferencesTable).where(inArray(notificationPreferencesTable.userId, [B]));
  assert.equal(rowsB.length, 1, "B still has exactly one row (before: two, one of them the caller's)");
  assert.equal(rowsB[0]!.id, bOwn.id);
  assert.equal(rowsB[0]!.inAppEnabled, true, "B's switches unchanged");
  assert.equal(rowsA.length, 1, "the caller's row stays the caller's");
  assert.equal(rowsA[0]!.id, aOwn.id);
  assert.equal(rowsA[0]!.inAppEnabled, false, "its own switch did change");
  assert.equal(rowsA[0]!.safetyAlertsEnabled, true, "forced on");
  // Naming another row's id is ignored too.
  const again = await setPreferences(A, { id: bOwn.id, tradeAlertsEnabled: false });
  assert.equal(again.id, aOwn.id);
  assert.equal(again.tradeAlertsEnabled, false);
});

test("in-app off still delivers SAFETY and RISK alerts; other categories are skipped", async () => {
  await setPreferences(A, { inAppEnabled: false });
  const base = { sourceBuild: "LL" as const, title: "t", message: "m", userId: A };
  const safety = await notify({ ...base, type: "SAFETY", severity: "WARNING", dedupeKey: `${KEY}:safety` });
  const risk = await notify({ ...base, type: "RISK", severity: "WARNING", dedupeKey: `${KEY}:risk` });
  const trade = await notify({ ...base, type: "TRADE", severity: "INFO", dedupeKey: `${KEY}:trade` });
  assert.equal(safety.status, "CREATED", "SAFETY WARNING (before: SKIPPED in_app_enabled=false)");
  assert.equal(risk.status, "CREATED", "RISK WARNING (before: SKIPPED)");
  assert.equal(trade.status, "SKIPPED");
  assert.equal(trade.reason, "in_app_enabled=false");
  assert.equal(safety.notification?.userId, A);
});
