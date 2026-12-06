// Route sweep, batch 3 — 23 trader/investor routers behind the production gate stack.
//
// Mounted exactly as routes/index.ts mounts them: the global sign-in gate
// (requireAuthOrPublic), then the product-role gate (enforceProductRoleAccess),
// then the routers. Every registered route is called as: no session, a trader,
// an investor and an admin, with all outbound network refused.
//   • signed out → 401 on every route (none of these paths is public);
//   • an investor is view-only → 403 on every mutation except its own
//     allocation request (the one allow-listed investor write);
//   • admin namespaces and the live-trading operator surface refuse a trader;
//   • every parameterless trader read answers 200, and no route of any method
//     answers 5xx to a trader sending an empty body.
//
// Run: pnpm --filter @workspace/api-server run test:routes-sweep-batch3
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { Router as makeRouter, type Router } from "express";
import cookieParser from "cookie-parser";
import { inArray } from "drizzle-orm";
import { authUserSessionsTable, db, usersTable } from "@workspace/db";
import { attachAuthUser } from "../../lib/auth/middleware.js";
import { createUserSession } from "../../lib/auth/userSessions.js";
import { requireAuthOrPublic } from "../../lib/auth/globalGate.js";
import { enforceProductRoleAccess } from "../../lib/auth/productRole.js";
import decisionIntelligenceRouter from "../decisionIntelligence.js";
import agentEcosystemRouter from "../agentEcosystem.js";
import personalEdgeRouter from "../personalEdge.js";
import agentsRouter from "../agents.js";
import validationCommandCenterRouter from "../validationCommandCenter.js";
import meInvestorRouter from "../meInvestor.js";
import meSharedAccountRouter from "../meSharedAccount.js";
import portfolioRouter from "../portfolio.js";
import validationPipelineRouter from "../validationPipeline.js";
import selfTradeAiRouter from "../selfTradeAi.js";
import ecosystemRouter from "../ecosystem.js";
import continuousValidationRouter from "../continuousValidation.js";
import aaciRouter from "../aaci.js";
import adversarialValidationRouter from "../adversarialValidation.js";
import meMasterLiveAccessRouter from "../meMasterLiveAccess.js";
import meMarketContextRouter from "../meMarketContext.js";
import setupsAndCoachRouter from "../setupsAndCoach.js";
import economyRouter from "../economy.js";
import temporalIntelligenceRouter from "../temporalIntelligence.js";
import replayLabSimRouter from "../replayLabSim.js";
import userReadinessRouter from "../userReadiness.js";
import traderDNARouter from "../traderDNA.js";
import liveTradingRouter from "../liveTrading.js";

const ROUTERS: Array<[string, Router]> = [
  ["decisionIntelligence", decisionIntelligenceRouter],
  ["agentEcosystem", agentEcosystemRouter],
  ["personalEdge", personalEdgeRouter],
  ["agents", agentsRouter],
  ["validationCommandCenter", validationCommandCenterRouter],
  ["meInvestor", meInvestorRouter],
  ["meSharedAccount", meSharedAccountRouter],
  ["portfolio", portfolioRouter],
  ["validationPipeline", validationPipelineRouter],
  ["selfTradeAi", selfTradeAiRouter],
  ["ecosystem", ecosystemRouter],
  ["continuousValidation", continuousValidationRouter],
  ["aaci", aaciRouter],
  ["adversarialValidation", adversarialValidationRouter],
  ["meMasterLiveAccess", meMasterLiveAccessRouter],
  ["meMarketContext", meMarketContextRouter],
  ["setupsAndCoach", setupsAndCoachRouter],
  ["economy", economyRouter],
  ["temporalIntelligence", temporalIntelligenceRouter],
  ["replayLabSim", replayLabSimRouter],
  ["userReadiness", userReadinessRouter],
  ["traderDNA", traderDNARouter],
  ["liveTrading", liveTradingRouter],
];
// Live-trading operator surface: arm/disarm, the kill switch and the approval queue.
const OPERATOR = /^\/live-trading\/(arm|disarm|kill-switch|reset-kill-switch|approval|state|readiness|audit|approvals)/;
const EMAILS = { user: "qa+sweep3-user@arx.test", investor: "qa+sweep3-inv@arx.test", admin: "qa+sweep3-admin@arx.test" };

const realFetch = globalThis.fetch;
let server: Server;
let base = "";
const cookie: Record<keyof typeof EMAILS, string> = { user: "", investor: "", admin: "" };

type RouteDef = { method: string; path: string; from: string };
function routesOf(name: string, r: Router): RouteDef[] {
  const out: RouteDef[] = [];
  for (const layer of (r as unknown as { stack: Array<{ route?: { path: string | string[]; methods: Record<string, boolean> } }> }).stack) {
    if (!layer.route) continue;
    for (const p of ([] as string[]).concat(layer.route.path)) {
      for (const m of Object.keys(layer.route.methods)) out.push({ method: m.toUpperCase(), path: p, from: name });
    }
  }
  return out;
}
const fill = (p: string) => p.replace(/:([A-Za-z]+)/g, "999999");
const ALL = ROUTERS.flatMap(([n, r]) => routesOf(n, r));
const isAdminArea = (r: RouteDef) => r.path.startsWith("/admin/") || OPERATOR.test(r.path);

async function call(r: RouteDef, c?: string): Promise<Response> {
  return realFetch(`${base}/api${fill(r.path)}`, {
    method: r.method,
    headers: { "content-type": "application/json", ...(c ? { cookie: c } : {}) },
    body: r.method === "GET" ? undefined : "{}",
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
  globalThis.fetch = (async (u: string | URL | Request, i?: RequestInit) => {
    const s = typeof u === "string" ? u : u instanceof URL ? u.href : u.url;
    if (!s.startsWith("http://127.0.0.1")) throw new Error(`offline (qa sweep): ${s}`);
    return realFetch(u, i);
  }) as typeof fetch;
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
  const api = makeRouter();
  api.use(requireAuthOrPublic);
  api.use(enforceProductRoleAccess);
  for (const [, r] of ROUTERS) api.use(r);
  app.use("/api", api);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanup();
});

test("the sweep covers every route of the 23 routers", () => {
  for (const [n, r] of ROUTERS) assert.ok(routesOf(n, r).length >= 1, `${n} registers no route`);
  assert.ok(ALL.length >= 230, `found ${ALL.length} routes`);
});

test("signed out: every route answers 401", async () => {
  const open: string[] = [];
  for (const r of ALL) {
    const res = await call(r);
    if (res.status !== 401) open.push(`${r.method} ${r.path} (${r.from}) → ${res.status}`);
  }
  assert.deepEqual(open, []);
});

// The one investor self-service write (productRole INVESTOR_SELF_SERVICE_WRITE_PATHS).
const INVESTOR_WRITES = new Set(["POST /me/investor/allocation"]);

test("an investor is view-only: every mutation but its own allocation request answers 403", async () => {
  const leaks: string[] = [];
  for (const r of ALL.filter((x) => x.method !== "GET" && !INVESTOR_WRITES.has(`${x.method} ${x.path}`))) {
    const res = await call(r, cookie.investor);
    if (res.status !== 403) leaks.push(`${r.method} ${r.path} (${r.from}) → ${res.status}`);
  }
  assert.deepEqual(leaks, []);
  // The allow-listed write reaches its handler (an empty body is refused as invalid, not forbidden).
  const own = await call({ method: "POST", path: "/me/investor/allocation", from: "meInvestor" }, cookie.investor);
  assert.equal(own.status, 400);
});

test("admin namespaces and the live-trading operator surface refuse a trader and an investor", async () => {
  const area = ALL.filter(isAdminArea);
  assert.ok(area.length >= 25, `found ${area.length} admin/operator routes`);
  const leaks: string[] = [];
  for (const who of ["user", "investor"] as const) {
    for (const r of area) {
      const res = await call(r, cookie[who]);
      if (res.status !== 403) leaks.push(`${who}: ${r.method} ${r.path} (${r.from}) → ${res.status}`);
    }
  }
  assert.deepEqual(leaks, []);
});

test("a trader's parameterless reads answer 200 and no route answers 5xx", async () => {
  const bad: string[] = [];
  for (const r of ALL.filter((x) => !isAdminArea(x))) {
    const res = await call(r, cookie.user);
    const readOk = r.method !== "GET" || r.path.includes(":") || res.status === 200;
    if (res.status >= 500 || !readOk) bad.push(`${r.method} ${r.path} (${r.from}) → ${res.status}`);
  }
  assert.deepEqual(bad, []);
});

test("an admin passes the gate on every parameterless admin-area read", async () => {
  const refused: string[] = [];
  for (const r of ALL.filter((x) => isAdminArea(x) && x.method === "GET" && !x.path.includes(":"))) {
    const res = await call(r, cookie.admin);
    if (res.status === 401 || res.status === 403 || res.status >= 500) refused.push(`${r.path} (${r.from}) → ${res.status}`);
  }
  assert.deepEqual(refused, []);
});
