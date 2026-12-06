// Shared Bridge Pool view anomaly detector against a real DB.
// Run: pnpm --filter @workspace/api-server run test:pool-view-anomaly
import { test } from "node:test";
import assert from "node:assert/strict";
import { db, usersTable, adminActionAuditLogTable, userAlertsTable } from "@workspace/db";
import { eq, like } from "drizzle-orm";
import { sweepPoolViewAnomalies } from "../poolViewAnomalyDetector.js";

const NOW = new Date("2026-12-06T12:00:00Z");
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

test("new-origin and burst alerts reach every admin, including one stored as lowercase 'admin'", async () => {
  const [upper] = await db.insert(usersTable).values({ email: "ops.upper@pool.test", name: "U", role: "ADMIN" }).returning();
  const [lower] = await db.insert(usersTable).values({ email: "ops.lower@pool.test", name: "L", role: "admin" }).returning();
  const [sys] = await db.insert(usersTable).values({ email: "seed@pool.test", name: "S", role: "ADMIN", isSystemUser: true }).returning();
  const [trader] = await db.insert(usersTable).values({ email: "trader@pool.test", name: "T", role: "USER" }).returning();

  // Old view from a known origin (before the window), then a new IP and a burst.
  await db.insert(adminActionAuditLogTable).values({ adminId: upper!.id, adminRole: "ADMIN", action: "ALLOCATION_POOL_VIEWED", ipAddress: "10.0.0.1", createdAt: minsAgo(120) });
  await db.insert(adminActionAuditLogTable).values({ adminId: upper!.id, adminRole: "ADMIN", action: "ALLOCATION_POOL_VIEWED", ipAddress: "10.0.0.1", createdAt: minsAgo(2) });
  await db.insert(adminActionAuditLogTable).values({ adminId: upper!.id, adminRole: "ADMIN", action: "ALLOCATION_POOL_VIEWED", ipAddress: "203.0.113.9", createdAt: minsAgo(1) });
  for (let i = 0; i < 6; i++) {
    await db.insert(adminActionAuditLogTable).values({ adminId: lower!.id, adminRole: "ADMIN", action: "ALLOCATION_POOL_VIEWED", ipAddress: "10.0.0.2", createdAt: minsAgo(3 + i) });
  }

  const r = await sweepPoolViewAnomalies(NOW);
  assert.equal(r.recipients, 2, "both real admins; not the system user or the trader");
  assert.equal(r.burstAlerts, 1);
  assert.equal(r.newOriginAlerts, 2, "203.0.113.9 for upper, and lower's first-ever origin");
  assert.equal(r.errors, 0);

  const lowerAlerts = await db.select().from(userAlertsTable).where(eq(userAlertsTable.userId, lower!.id));
  assert.ok(lowerAlerts.some((a) => a.alertType.startsWith("pool_view_burst:")), "lowercase-role admin is alerted");
  assert.ok(lowerAlerts.some((a) => a.alertType.startsWith("pool_view_new_origin:")));
  assert.equal((await db.select().from(userAlertsTable).where(eq(userAlertsTable.userId, sys!.id))).length, 0);
  assert.equal((await db.select().from(userAlertsTable).where(eq(userAlertsTable.userId, trader!.id))).length, 0);
  const msg = lowerAlerts.map((a) => a.message).join(" ");
  assert.ok(!msg.includes("ops.lower@pool.test"), "emails are masked");

  // Idempotent within the hour.
  await sweepPoolViewAnomalies(NOW);
  const again = await db.select().from(userAlertsTable).where(like(userAlertsTable.alertType, "pool_view_%"));
  assert.equal(again.length, lowerAlerts.length * 2);
});

test("an empty window does nothing", async () => {
  const r = await sweepPoolViewAnomalies(new Date("2030-01-01T00:00:00Z"));
  assert.deepEqual(r, { scanned: 0, recipients: 0, newOriginAlerts: 0, burstAlerts: 0, errors: 0 });
});

test("maskEmail never returns an address unmasked", async () => {
  const { maskEmail } = await import("../poolViewAnomalyDetector.js") as { maskEmail: (e: string | null) => string };
  assert.equal(maskEmail("a@corp.com"), "a*@corp.com");
  assert.equal(maskEmail("alice@corp.com"), "al***@corp.com");
  assert.equal(maskEmail(null), "unknown account");
  assert.equal(maskEmail("not-an-email"), "unknown account");
});
