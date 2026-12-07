// Admin route authorization sweep, batch 1 — real routers, real sessions, real DB.
//
// Every route registered by these admin routers is called as: no session,
// a trader (USER), an INVESTOR, and an ADMIN. Nobody but an admin/owner may
// get past the gate (a 2xx/4xx-from-the-handler for a non-admin would mean the
// handler ran). Admin list reads must answer 200.
//
// Run: pnpm --filter @workspace/api-server run test:admin-routes-authz-batch1
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Router } from "express";
import cookieParser from "cookie-parser";
import { inArray } from "drizzle-orm";
import { authUserSessionsTable, db, usersTable } from "@workspace/db";
import { attachAuthUser } from "../../lib/auth/middleware.js";
import { createUserSession } from "../../lib/auth/userSessions.js";
import adminInvestorsRouter from "../adminInvestors.js";
import { adminFundBookRouter } from "../adminFundBook.js";
import adminUserControlRouter from "../adminUserControl.js";
import adminAuditCenterRouter from "../adminAuditCenter.js";
import { adminWaterfallRouter } from "../adminWaterfall.js";
import adminEaUpdatesRouter from "../adminEaUpdates.js";

const ROUTERS: Array<[string, Router]> = [
  ["adminInvestors", adminInvestorsRouter], ["adminFundBook", adminFundBookRouter],
  ["adminUserControl", adminUserControlRouter], ["adminAuditCenter", adminAuditCenterRouter],
  ["adminWaterfall", adminWaterfallRouter], ["adminEaUpdates", adminEaUpdatesRouter],
];
const EMAILS = { user: "qa+authz1-user@arx.test", investor: "qa+authz1-inv@arx.test", admin: "qa+authz1-admin@arx.test" };

let server: Server;
let base = "";
const cookie: Record<keyof typeof EMAILS, string> = { user: "", investor: "", admin: "" };

type RouteDef = { method: string; path: string; from: string };
function routesOf(name: string, r: Router): RouteDef[] {
  const out: RouteDef[] = [];
  for (const layer of (r as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: layer.route.path, from: name });
  }
  return out;
}
const fill = (p: string) => p.replace(/:([A-Za-z]+)/g, (_m, k: string) => (/key|Key/.test(k) ? "QA_POOL" : "999999"));

async function call(method: string, path: string, c?: string): Promise<Response> {
  return fetch(`${base}/api${path}`, {
    method,
    headers: { "content-type": "application/json", ...(c ? { cookie: c } : {}) },
    body: method === "GET" ? undefined : JSON.stringify({ reason: "qa authz sweep", confirmPhrase: "nope" }),
  });
}

async function cleanup(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, Object.values(EMAILS)))).map((x) => x.id);
  if (ids.length) {
    await db.delete(authUserSessionsTable).where(inArray(authUserSessionsTable.userId, ids));
    await db.delete(usersTable).where(inArray(usersTable.id, ids));
  }
}

before(async () => {
  await cleanup();
  for (const [k, role] of [["user", "USER"], ["investor", "INVESTOR"], ["admin", "ADMIN"]] as const) {
    const [u] = await db.insert(usersTable).values({ email: EMAILS[k], name: k, role, isSystemUser: true }).returning({ id: usersTable.id });
    cookie[k] = `arx_user_session=${(await createUserSession({ userId: u!.id })).rawToken}`;
  }
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(attachAuthUser);
  app.use((req, _res, next) => {
    const noop = () => {};
    (req as unknown as { log: unknown }).log = { error: noop, warn: noop, info: noop, debug: noop };
    next();
  });
  for (const [, r] of ROUTERS) app.use("/api", r);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanup();
});

const ALL = ROUTERS.flatMap(([n, r]) => routesOf(n, r));

test("the sweep covers every route of the six routers", () => {
  assert.ok(ALL.length >= 60, `found ${ALL.length} routes`);
});

test("no session: every admin route refuses (401/403) before its handler runs", async () => {
  const leaks: string[] = [];
  for (const r of ALL) {
    const res = await call(r.method, fill(r.path));
    if (res.status !== 401 && res.status !== 403) leaks.push(`${r.method} ${r.path} (${r.from}) → ${res.status}`);
  }
  assert.deepEqual(leaks, []);
});

test("a trader and an investor get 403 on every admin route", async () => {
  const leaks: string[] = [];
  for (const who of ["user", "investor"] as const) {
    for (const r of ALL) {
      const res = await call(r.method, fill(r.path), cookie[who]);
      if (res.status !== 403) leaks.push(`${who}: ${r.method} ${r.path} (${r.from}) → ${res.status}`);
    }
  }
  assert.deepEqual(leaks, []);
});

test("an admin passes the gate: list reads answer 200", async () => {
  for (const path of ["/admin/investors", "/admin/fundbook/pools", "/admin/fundbook/trade-allocations", "/admin/user-control/users",
    "/admin/audit/center", "/admin/audit/categories", "/admin/fundbook/waterfall", "/admin/ea/manifests", "/admin/ea/update-reports",
    "/admin/investor-strategy-profiles", "/admin/investors/performance-batches", "/admin/audit/pool-views"]) {
    const res = await call("GET", path, cookie.admin);
    assert.equal(res.status, 200, `${path} → ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
});

test("an admin reaching an unknown record gets a handler answer, not a gate refusal", async () => {
  const res = await call("GET", "/admin/investors/999999", cookie.admin);
  assert.ok(res.status !== 401 && res.status !== 403, `got ${res.status}`);
});
