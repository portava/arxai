// Admin route authorization sweep, batch 2 — real routers, real sessions, real DB.
//
// These 24 admin routers have no shared guard: each handler calls its own
// requireAdmin()/operator check first. One forgotten call would let any
// signed-in trader run an admin action. Every registered route is called as:
// no session, a trader (USER), an INVESTOR, and an ADMIN. Only the admin may
// get past the gate; every parameterless admin read must reach its handler.
//
// Run: pnpm --filter @workspace/api-server run test:admin-routes-authz-batch2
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
import adminAaciLearningRouter from "../adminAaciLearning.js";
import adminOneClickRouter from "../adminOneClick.js";
import { adminFundControlsRouter } from "../adminFundControls.js";
import adminSecurityRouter from "../adminSecurity.js";
import adminEleanorVoiceRouter from "../adminEleanorVoice.js";
import { adminCapitalRouter } from "../adminCapital.js";
import adminMarketDataDiagnosticsRouter from "../adminMarketDataDiagnostics.js";
import adminLiveFirstTestModeRouter from "../adminLiveFirstTestMode.js";
import adminSharedMasterRouter from "../adminSharedMaster.js";
import adminRiskProfileRouter from "../adminRiskProfile.js";
import adminSelfTradeAiRouter from "../adminSelfTradeAi.js";
import adminRiskTemplatesRouter from "../adminRiskTemplates.js";
import { adminEleanorQualityRouter } from "../adminEleanorQuality.js";
import adminLiveAccountRouter from "../adminLiveAccount.js";
import adminLaunchReadinessRouter from "../adminLaunchReadiness.js";
import adminTimingBrainRouter from "../adminTimingBrain.js";
import adminEleanorExecutionRouter from "../adminEleanorExecution.js";
import adminDerivStatusRouter from "../adminDerivStatus.js";
import adminGovernanceRouter from "../adminGovernance.js";
import adminOwnerDecisionsRouter from "../adminOwnerDecisions.js";
import adminValidationEvidenceRouter from "../adminValidationEvidence.js";
import { adminIntelligenceRouter } from "../adminIntelligence.js";
import adminProviderHealthRouter from "../adminProviderHealth.js";
import adminChartTruthRouter from "../adminChartTruth.js";

const ROUTERS: Array<[string, Router]> = [
  ["adminAaciLearning", adminAaciLearningRouter],
  ["adminOneClick", adminOneClickRouter],
  ["adminFundControls", adminFundControlsRouter],
  ["adminSecurity", adminSecurityRouter],
  ["adminEleanorVoice", adminEleanorVoiceRouter],
  ["adminCapital", adminCapitalRouter],
  ["adminMarketDataDiagnostics", adminMarketDataDiagnosticsRouter],
  ["adminLiveFirstTestMode", adminLiveFirstTestModeRouter],
  ["adminSharedMaster", adminSharedMasterRouter],
  ["adminRiskProfile", adminRiskProfileRouter],
  ["adminSelfTradeAi", adminSelfTradeAiRouter],
  ["adminRiskTemplates", adminRiskTemplatesRouter],
  ["adminEleanorQuality", adminEleanorQualityRouter],
  ["adminLiveAccount", adminLiveAccountRouter],
  ["adminLaunchReadiness", adminLaunchReadinessRouter],
  ["adminTimingBrain", adminTimingBrainRouter],
  ["adminEleanorExecution", adminEleanorExecutionRouter],
  ["adminDerivStatus", adminDerivStatusRouter],
  ["adminGovernance", adminGovernanceRouter],
  ["adminOwnerDecisions", adminOwnerDecisionsRouter],
  ["adminValidationEvidence", adminValidationEvidenceRouter],
  ["adminIntelligence", adminIntelligenceRouter],
  ["adminProviderHealth", adminProviderHealthRouter],
  ["adminChartTruth", adminChartTruthRouter],
];
const EMAILS = { user: "qa+authz2-user@arx.test", investor: "qa+authz2-inv@arx.test", admin: "qa+authz2-admin@arx.test", owner: "qa+authz2-owner@arx.test" };
// First Live Test Mode is OWNER-only by design: a plain ADMIN is refused.
const OWNER_ONLY = new Set(["/admin/live/first-live-test-mode/status"]);

let server: Server;
let base = "";
const cookie: Record<keyof typeof EMAILS, string> = { user: "", investor: "", admin: "", owner: "" };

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
  for (const [k, role] of [["user", "USER"], ["investor", "INVESTOR"], ["admin", "ADMIN"], ["owner", "OWNER"]] as const) {
    const [u] = await db.insert(usersTable).values({ email: EMAILS[k], name: k, role, isSystemUser: true }).returning({ id: usersTable.id });
    cookie[k] = `arx_user_session=${(await createUserSession({ userId: u!.id })).rawToken}`;
  }
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(attachAuthUser);
  app.use((req, _res, next) => {
    const noop = () => {};
    (req as unknown as { log: unknown }).log = { error: noop, warn: noop, info: noop, debug: noop, child: () => ({ error: noop, warn: noop, info: noop, debug: noop }) };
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

test("the sweep covers every route of the 24 routers", () => {
  for (const [n, r] of ROUTERS) assert.ok(routesOf(n, r).length >= 1, `${n} registers no route`);
  assert.ok(ALL.length >= 90, `found ${ALL.length} routes`);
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

test("an admin passes the gate on every parameterless read", async () => {
  const refused: string[] = [];
  for (const r of ALL.filter((x) => x.method === "GET" && !x.path.includes(":") && !OWNER_ONLY.has(x.path))) {
    const res = await call("GET", r.path, cookie.admin);
    if (res.status === 401 || res.status === 403) refused.push(`${r.path} (${r.from}) → ${res.status}`);
  }
  assert.deepEqual(refused, []);
});

test("owner-only reads refuse a plain admin and answer the owner", async () => {
  for (const path of OWNER_ONLY) {
    const a = await call("GET", path, cookie.admin);
    assert.equal(a.status, 403);
    assert.equal(((await a.json()) as { error?: string }).error, "OWNER_REQUIRED");
    const o = await call("GET", path, cookie.owner);
    assert.equal(o.status, 200, `${path} as owner → ${o.status}`);
  }
});
