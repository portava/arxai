// Admin step-up: a client cannot claim re-authentication. Real router, real
// database (security settings, cooldowns, hash-chained audit); only the
// session is a stand-in.
//
// Before: POST /admin/security/operational-mode forwarded the body's
// `reauthenticated: true` to the step-up check, which accepts REAUTH for every
// dangerous admin action. Any admin client could skip the confirm phrase, and
// the audit recorded a re-authentication that never happened (no server-side
// re-auth record exists).
//
// Run: pnpm --filter @workspace/api-server run test:admin-step-up-reauth-claim

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db, securityCooldownsTable, securityEventsTable } from "@workspace/db";
import router from "../adminSecurity.js";
import { getOperationalMode, setOperationalMode } from "../../lib/security/operationalMode.js";
import { hashScope } from "../../lib/security/cooldowns.js";
import { readStepUpContext } from "../../lib/security/dangerousAction.js";

const ADMIN = 1_930_000_000 + (process.pid % 50_000) * 3;
const LOCKED_ADMIN = ADMIN + 1;
const TRADER = ADMIN + 2;
const scopes = [ADMIN, LOCKED_ADMIN].map((id) => hashScope("admin", String(id)));
let server: Server;
let base = "";
let originalMode = "NORMAL";

before(async () => {
  originalMode = (await getOperationalMode()).mode;
  await db.delete(securityCooldownsTable).where(inArray(securityCooldownsTable.scopeKey, scopes));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = Number(req.header("x-test-user") ?? 0);
    if (id) (req as unknown as { authUser: unknown }).authUser = { id, role: id === TRADER ? "trader" : "admin" };
    next();
  });
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await setOperationalMode({ mode: originalMode, reason: "test restore", changedBy: ADMIN });
  await db.delete(securityCooldownsTable).where(inArray(securityCooldownsTable.scopeKey, scopes));
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const post = (user: number, body: Record<string, unknown>) =>
  fetch(`${base}/admin/security/operational-mode`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-test-user": String(user) } : {}) },
    body: JSON.stringify(body),
  });

test("a body claim of re-authentication does not pass the step-up", async () => {
  const before = (await getOperationalMode()).mode;
  const r = await post(ADMIN, { mode: "LOCKDOWN", reason: "drill", reauthenticated: true });
  assert.equal(r.status, 403, "before: 200 and the mode changed");
  const body = await r.json() as { error: string; acceptableMethods: string[] };
  assert.equal(body.error, "STEP_UP_REQUIRED");
  assert.deepEqual(body.acceptableMethods, ["CONFIRM_PHRASE", "REAUTH"]);
  assert.equal((await getOperationalMode()).mode, before, "mode unchanged");
  assert.deepEqual(readStepUpContext({ body: { reauthenticated: true, confirmPhrase: "x" } } as never),
    { confirmPhrase: "x", reauthenticated: false });
});

test("the confirm phrase passes, and the audit names the method actually used", async () => {
  const r = await post(ADMIN, { mode: "LOCKDOWN", reason: "drill", confirmPhrase: "SET SECURITY MODE", reauthenticated: true });
  assert.equal(r.status, 200);
  assert.equal((await r.json() as { mode: string }).mode, "LOCKDOWN");
  const [audit] = await db.select().from(securityEventsTable)
    .where(and(eq(securityEventsTable.actorUserId, ADMIN), eq(securityEventsTable.eventType, "ADMIN_APPROVAL")))
    .orderBy(desc(securityEventsTable.id)).limit(1);
  assert.equal((audit!.metadata as { methodUsed: string }).methodUsed, "CONFIRM_PHRASE");
});

test("non-admins are refused; failed confirmations past the limit (5 per 10 min) lock the action", async () => {
  assert.equal((await post(0, { mode: "NORMAL", reason: "x" })).status, 401);
  assert.equal((await post(TRADER, { mode: "NORMAL", reason: "nope" })).status, 403);
  // The limiter allows 5 failures per window; the 6th trips the 30-minute lock.
  for (let i = 0; i < 6; i++) {
    assert.equal((await post(LOCKED_ADMIN, { mode: "NORMAL", reason: "guess", confirmPhrase: "WRONG" })).status, 403);
  }
  const locked = await post(LOCKED_ADMIN, { mode: "NORMAL", reason: "now right", confirmPhrase: "SET SECURITY MODE" });
  assert.equal(locked.status, 429);
  assert.equal((await locked.json() as { error: string }).error, "ADMIN_ACTION_LOCKED");
});
