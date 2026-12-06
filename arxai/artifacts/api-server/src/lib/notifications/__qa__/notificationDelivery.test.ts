// Notification delivery on a real database: web-push send (the push network is
// a test double), the canonical safety-alert catalog, and ingest. Nothing
// leaves the machine.
//
// Before: the push sender read minimumPushSeverity from the push-subscription
// preferences, which have no such column, so a trader's "critical only"
// setting was ignored; an unknown alert kind that is an Object prototype name
// ("toString") crashed fireSafetyAlert; ingest read `invalidationReason ??
// tradeWindowReason` on columns that default to "", so a decision held for a
// trade-window reason (stale data) never alerted.
//
// Run: pnpm --filter @workspace/api-server run test:notification-delivery

import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray, like } from "drizzle-orm";

const pushed: Array<{ endpoint: string; payload: Record<string, unknown> }> = [];
mock.module("web-push", {
  defaultExport: {
    setVapidDetails() {},
    async sendNotification(sub: { endpoint: string }, body: string) {
      if (sub.endpoint.includes("gone")) throw Object.assign(new Error("gone"), { statusCode: 410 });
      if (sub.endpoint.includes("boom")) throw Object.assign(new Error("boom"), { statusCode: 500 });
      pushed.push({ endpoint: sub.endpoint, payload: JSON.parse(body) });
    },
  },
});

const {
  db, alertDeliveryLogsTable, notificationPreferencesTable, notificationsTable,
  tradeDecisionLogsTable, userNotificationPreferencesTable, userPushSubscriptionsTable,
} = await import("@workspace/db");
const { sendPushToUser } = await import("../../push/sendService.js");
const { fireSafetyAlert } = await import("../safetyAlertCatalog.js");
const { ingest } = await import("../ingest.js");

const A = 1_920_000_000 + (process.pid % 50_000) * 2;
const B = A + 1;
const USERS = [A, B];
const TAG = `qa-deliv-${process.pid}`;
const keys = { p256dh: "k", auth: "a" };

async function cleanup(): Promise<void> {
  await db.delete(notificationsTable).where(inArray(notificationsTable.userId, USERS));
  await db.delete(alertDeliveryLogsTable).where(inArray(alertDeliveryLogsTable.userId, USERS));
  await db.delete(userPushSubscriptionsTable).where(inArray(userPushSubscriptionsTable.userId, USERS));
  await db.delete(userNotificationPreferencesTable).where(inArray(userNotificationPreferencesTable.userId, USERS));
  await db.delete(notificationPreferencesTable).where(inArray(notificationPreferencesTable.userId, USERS));
  await db.delete(tradeDecisionLogsTable).where(like(tradeDecisionLogsTable.symbol, `${TAG}%`));
}
const savedEnv = { pub: process.env["VAPID_PUBLIC_KEY"], priv: process.env["VAPID_PRIVATE_KEY"] };
before(async () => {
  await cleanup();
  await db.insert(userPushSubscriptionsTable).values([
    { userId: A, endpointHash: `${TAG}-ok`, subscriptionJson: JSON.stringify({ endpoint: `https://push.test/${TAG}/a-ok`, keys }), status: "active" },
    { userId: A, endpointHash: `${TAG}-gone`, subscriptionJson: JSON.stringify({ endpoint: `https://push.test/${TAG}/a-gone`, keys }), status: "active" },
    { userId: A, endpointHash: `${TAG}-boom`, subscriptionJson: JSON.stringify({ endpoint: `https://push.test/${TAG}/a-boom`, keys }), status: "active" },
    { userId: A, endpointHash: `${TAG}-bad`, subscriptionJson: "not json", status: "active" },
    { userId: A, endpointHash: `${TAG}-old`, subscriptionJson: JSON.stringify({ endpoint: `https://push.test/${TAG}/a-old`, keys }), status: "revoked" },
    { userId: B, endpointHash: `${TAG}-b`, subscriptionJson: JSON.stringify({ endpoint: `https://push.test/${TAG}/b-ok`, keys }), status: "active" },
  ]);
  await db.insert(userNotificationPreferencesTable).values([{ userId: A, pushEnabled: true }, { userId: B, pushEnabled: true }]);
});
after(async () => {
  await cleanup();
  if (savedEnv.pub === undefined) delete process.env["VAPID_PUBLIC_KEY"]; else process.env["VAPID_PUBLIC_KEY"] = savedEnv.pub;
  if (savedEnv.priv === undefined) delete process.env["VAPID_PRIVATE_KEY"]; else process.env["VAPID_PRIVATE_KEY"] = savedEnv.priv;
});

const statusOf = async (hash: string) =>
  (await db.select().from(userPushSubscriptionsTable).where(eq(userPushSubscriptionsTable.endpointHash, hash)))[0]!.status;

test("push: fails closed without VAPID, then reaches only the trader's own live subscriptions", async () => {
  delete process.env["VAPID_PUBLIC_KEY"];
  delete process.env["VAPID_PRIVATE_KEY"];
  const off = await sendPushToUser(A, { title: "t", body: "b", severity: "warning" });
  assert.deepEqual([off.configured, off.sent, off.reason], [false, 0, "vapid_not_configured"]);

  process.env["VAPID_PUBLIC_KEY"] = "test-public";
  process.env["VAPID_PRIVATE_KEY"] = "test-private";
  const r = await sendPushToUser(A, { title: "x".repeat(200), body: "b", severity: "warning", url: "javascript:alert(1)" });
  assert.deepEqual([r.sent, r.failed, r.revoked], [1, 1, 2]);
  assert.deepEqual(pushed.map((p) => p.endpoint), [`https://push.test/${TAG}/a-ok`], "never B's device, never a revoked one");
  assert.equal(pushed[0]!.payload["url"], "/notifications", "unsafe deep link replaced");
  assert.equal(String(pushed[0]!.payload["title"]).length, 120);
  assert.equal(await statusOf(`${TAG}-gone`), "revoked", "410 retires the endpoint");
  assert.equal(await statusOf(`${TAG}-bad`), "failed", "malformed row retired");
  assert.equal(await statusOf(`${TAG}-boom`), "active", "a 500 is retried next time");
  const logs = await db.select().from(alertDeliveryLogsTable).where(eq(alertDeliveryLogsTable.userId, A));
  assert.deepEqual(logs.map((l) => l.deliveryStatus).sort(), ["delivered", "failed", "revoked", "skipped"]);
});

test("push: the trader's minimum push severity is honoured; CRITICAL always goes", async () => {
  pushed.length = 0;
  await db.insert(notificationPreferencesTable).values({ userId: A, minimumPushSeverity: "critical" });
  const warn = await sendPushToUser(A, { title: "t", body: "b", severity: "warning" });
  assert.equal(warn.reason, "below_min_severity", "before: sent despite 'critical only'");
  assert.equal(pushed.length, 0);
  const crit = await sendPushToUser(A, { title: "t", body: "b", severity: "critical" });
  assert.equal(crit.sent, 1);

  await db.update(userNotificationPreferencesTable).set({ pushEnabled: false }).where(eq(userNotificationPreferencesTable.userId, A));
  assert.equal((await sendPushToUser(A, { title: "t", body: "b", severity: "critical" })).reason, "push_disabled_by_user");
  assert.equal((await sendPushToUser(A, { title: "t", body: "b" }, { bypassPreference: true })).sent, 1, "a CRITICAL safety bypass still delivers");
});

test("safety catalog: honest suffix, per-trader dedupe, unknown kinds fall back", async () => {
  const first = await fireSafetyAlert({ kind: "command_blocked", message: "risk gate refused", userId: A, symbol: "EUR/USD" });
  assert.equal(first.status, "CREATED");
  assert.equal(first.notification?.message, "Reason: risk gate refused — Alert only — the command was not delivered to the broker.");
  assert.equal(first.notification?.type, "SAFETY");
  const again = await fireSafetyAlert({ kind: "command_blocked", message: "again", userId: A, symbol: "EUR/USD" });
  assert.equal(again.status, "UPDATED", "same window folds into the same notification");
  assert.deepEqual([again.notification?.notificationId, again.notification?.repeatCount], [first.notification?.notificationId, 2]);
  assert.equal((await fireSafetyAlert({ kind: "command_blocked", message: "b", userId: B, symbol: "EUR/USD" })).status, "CREATED");
  const breach = await fireSafetyAlert({ kind: "risk_limit_breached", message: "daily loss", userId: A });
  assert.deepEqual([breach.notification?.severity, breach.notification?.actionRequired], ["CRITICAL", true]);
  for (const kind of ["toString", "not_a_kind"]) {
    const r = await fireSafetyAlert({ kind: kind as never, message: "x", userId: A });
    assert.equal(r.notification?.title, "Unknown safety alert kind", `${kind} (before: toString threw)`);
  }
});

test("ingest: a decision held for a trade-window reason alerts its owner, once", async () => {
  await db.insert(tradeDecisionLogsTable).values([
    { userId: A, symbol: `${TAG}-EURUSD`, shouldTrade: false, tradeWindowReason: "market data stale" },
    { userId: A, symbol: `${TAG}-GBPUSD`, shouldTrade: false, riskScore: 82 },
    { userId: B, symbol: `${TAG}-USDJPY`, shouldTrade: false, tradeWindowReason: "market data stale" },
  ]);
  await ingest({ userId: A, limitPerSource: 20 });
  const mine = await db.select().from(notificationsTable)
    .where(and(eq(notificationsTable.userId, A), eq(notificationsTable.sourceBuild, "AA")));
  const titles = mine.map((n) => `${n.type}:${n.title}:${n.symbol}`).sort();
  assert.deepEqual(titles, [
    `DATA:Decision HOLD — missing data:${TAG}-EURUSD`,
    `RISK:Decision HOLD — high risk:${TAG}-GBPUSD`,
  ], "before: only the risk-score row alerted");
  const second = await ingest({ userId: A, limitPerSource: 20 });
  const aa = second.stats.find((s) => s.source === "AA:trade_decision_logs")!;
  assert.equal(aa.created, 0, "re-running ingest creates nothing new");
  assert.equal((await db.select().from(notificationsTable).where(eq(notificationsTable.userId, B))).filter((n) => n.sourceBuild === "AA").length, 0, "B's decision is not A's");
});
