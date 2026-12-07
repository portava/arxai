// Trader readiness history is per trader — real router, real sessions, real DB.
//
// An evaluation is computed for one trader (its metrics, hard blocks and soft
// warnings describe that trader's paper P&L and limits) and persisted. The
// list routes and the notification ingest used to read every stored row, so
// one trader saw — and was notified about — another trader's readiness.
//
// Run: pnpm --filter @workspace/api-server run test:risk-governor-scope
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import cookieParser from "cookie-parser";
import { inArray, like, or } from "drizzle-orm";
import {
  authUserSessionsTable, db, notificationsTable, riskGovernorEvaluationsTable, riskGovernorEventsTable, usersTable,
} from "@workspace/db";
import { attachAuthUser } from "../../lib/auth/middleware.js";
import { createUserSession } from "../../lib/auth/userSessions.js";
import riskGovernorRouter from "../riskGovernor.js";
import { ingest } from "../../lib/notifications/ingest.js";

const EMAILS = { a: "qa+rgscope-a@arx.test", b: "qa+rgscope-b@arx.test", admin: "qa+rgscope-admin@arx.test" };
const LEGACY = "gov_qa_rgscope_legacy";

let server: Server;
let base = "";
const id: Record<keyof typeof EMAILS, number> = { a: 0, b: 0, admin: 0 };
const cookie: Record<keyof typeof EMAILS, string> = { a: "", b: "", admin: "" };
const govA = () => `gov_u${id.a}_qa_rgscope`;
const govB = () => `gov_u${id.b}_qa_rgscope`;

async function cleanup(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, Object.values(EMAILS)))).map((x) => x.id);
  const govLike = [LEGACY, ...ids.map((u) => `gov\\_u${u}\\_%`)];
  for (const t of [riskGovernorEvaluationsTable, riskGovernorEventsTable]) {
    await db.delete(t).where(or(...govLike.map((g) => like(t.governorId, g))));
  }
  await db.delete(notificationsTable).where(or(...govLike.map((g) => like(notificationsTable.dedupeKey, `%${g}%`))));
  if (ids.length) {
    await db.delete(authUserSessionsTable).where(inArray(authUserSessionsTable.userId, ids));
    await db.delete(usersTable).where(inArray(usersTable.id, ids));
  }
}

const lockedRow = (governorId: string) => ({
  governorId, overallStatus: "LOCKED", readinessScore: 10,
  hardBlocks: [{ code: "DAILY_LOSS_LIMIT", severity: "CRITICAL", message: "Daily loss -480 exceeds limit 300" }],
  metrics: { dailyPnl: -480, dailyLossLimit: 300 },
});

before(async () => {
  await cleanup();
  for (const [k, role] of [["a", "USER"], ["b", "USER"], ["admin", "ADMIN"]] as const) {
    const [u] = await db.insert(usersTable).values({ email: EMAILS[k], name: k, role, isSystemUser: true }).returning({ id: usersTable.id });
    id[k] = u!.id;
    cookie[k] = `arx_user_session=${(await createUserSession({ userId: u!.id })).rawToken}`;
  }
  await db.insert(riskGovernorEvaluationsTable).values([lockedRow(govA()), lockedRow(govB()), lockedRow(LEGACY)]);
  await db.insert(riskGovernorEventsTable).values([govA(), govB(), LEGACY].map((g) => ({
    governorId: g, eventType: "HARD_BLOCK", severity: "CRITICAL", message: "Daily loss -480 exceeds limit 300",
  })));
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(attachAuthUser);
  app.use("/api", riskGovernorRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await cleanup();
});

async function ids(path: string, key: "evaluations" | "events", c: string): Promise<string[]> {
  const res = await fetch(`${base}/api${path}`, { headers: { cookie: c } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, Array<{ governorId: string }>>;
  return body[key]!.map((r) => r.governorId);
}

test("a trader lists only their own evaluations; an operator lists the install", async () => {
  const a = await ids("/risk-governor/evaluations?limit=200", "evaluations", cookie.a);
  assert.ok(a.includes(govA()), "own evaluation listed");
  assert.ok(!a.includes(govB()), "another trader's evaluation must not be listed");
  assert.ok(!a.includes(LEGACY), "an untagged (install-wide) evaluation is operator-only");
  const admin = await ids("/risk-governor/evaluations?limit=200", "evaluations", cookie.admin);
  for (const g of [govA(), govB(), LEGACY]) assert.ok(admin.includes(g), `operator sees ${g}`);
});

test("a trader lists only their own governor events", async () => {
  const b = await ids("/risk-governor/events?limit=500", "events", cookie.b);
  assert.ok(b.includes(govB()));
  assert.ok(!b.includes(govA()) && !b.includes(LEGACY), `trader B saw ${b.filter((g) => g !== govB()).join(", ")}`);
});

test("a persisted evaluation is tagged with its trader and stays out of another trader's list", async () => {
  const res = await fetch(`${base}/api/risk-governor/evaluate`, { method: "POST", headers: { cookie: cookie.a } });
  assert.equal(res.status, 200);
  const g = ((await res.json()) as { governor: { governor_id: string } }).governor.governor_id;
  assert.match(g, new RegExp(`^gov_u${id.a}_`));
  assert.ok((await ids("/risk-governor/evaluations?limit=200", "evaluations", cookie.a)).includes(g));
  assert.ok(!(await ids("/risk-governor/evaluations?limit=200", "evaluations", cookie.b)).includes(g));
});

test("notification ingest files a trader's evaluation under that trader only", async () => {
  await ingest({ userId: id.b });
  await ingest({ userId: id.a });
  const rows = await db.select({ dedupeKey: notificationsTable.dedupeKey, userId: notificationsTable.userId }).from(notificationsTable)
    .where(or(like(notificationsTable.dedupeKey, `%${govA()}%`), like(notificationsTable.dedupeKey, `%${govB()}%`)));
  const forA = rows.filter((r) => r.dedupeKey.includes(govA()));
  assert.ok(forA.length >= 1, "A's locked evaluation raised a notification");
  for (const r of forA) assert.equal(r.userId, id.a, `A's readiness notification filed under ${r.userId}`);
  for (const r of rows.filter((x) => x.dedupeKey.includes(govB()))) assert.equal(r.userId, id.b, `B's readiness notification filed under ${r.userId}`);
});
