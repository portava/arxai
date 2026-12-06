// Admin Control actions report what actually happened (real DB; the internal
// HTTP proxy is replaced by a stubbed fetch so no network is touched).
// Run: pnpm --filter @workspace/api-server run test:admin-proxy-honesty
//
// Proxied actions used to be reported COMPLETED whatever the internal call
// returned. The "Emergency Trading Pause" button (EMERGENCY_WATCH_ONLY) calls
// /api/risk-governor/emergency-pause, which is not a registered route, so it
// answered COMPLETED + "mode: WATCH_ONLY" while nothing was paused.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { performAdminAction } from "../admin.js";
import { getConfig, patchConfig } from "../config.js";

const realFetch = globalThis.fetch;
const calls: string[] = [];
function stubFetch(status: number) {
  globalThis.fetch = (async (url: string | URL) => {
    calls.push(String(url));
    return new Response(JSON.stringify(status < 300 ? { ok: true } : { error: "stub" }), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
after(() => { globalThis.fetch = realFetch; });

test("the emergency-pause route the button calls is not registered (premise)", () => {
  const src = readFileSync(fileURLToPath(new URL("../../../routes/riskGovernor.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(src, /emergency-pause/);
});

test("EMERGENCY_WATCH_ONLY with a failed internal call is FAILED, not 'WATCH_ONLY', and sets no lock", async () => {
  await patchConfig({ currentSafetyLock: null, paperAutopilotEnabled: true });
  stubFetch(404);
  const r = await performAdminAction({ action: "EMERGENCY_WATCH_ONLY", reason: "test" });
  assert.equal(r.status, "FAILED");
  assert.equal(r.severity, "HIGH");
  assert.equal(r.result?.["mode"], undefined);
  assert.equal(r.result?.["tradingPaused"], false);
  assert.match(String(r.result?.["whatToDo"]), /\/api\/admin\/trading\/emergency-kill/);
  assert.match(String(r.result?.["error"]), /HTTP 404/);
  const cfg = await getConfig();
  assert.equal(cfg.currentSafetyLock, null);
  assert.equal(cfg.paperAutopilotEnabled, true);
});

test("EMERGENCY_WATCH_ONLY whose internal call succeeds still completes", async () => {
  stubFetch(200);
  const r = await performAdminAction({ action: "EMERGENCY_WATCH_ONLY", reason: "test" });
  assert.equal(r.status, "COMPLETED");
  assert.equal(r.result?.["mode"], "WATCH_ONLY");
  assert.equal((await getConfig()).currentSafetyLock, "EMERGENCY_WATCH_ONLY");
  await patchConfig({ currentSafetyLock: null });
});

test("STOP_PAPER_AUTOPILOT refused (401: the proxy carries no session) is FAILED and leaves config alone", async () => {
  await patchConfig({ paperAutopilotEnabled: true });
  stubFetch(401);
  const r = await performAdminAction({ action: "STOP_PAPER_AUTOPILOT" });
  assert.equal(r.status, "FAILED");
  assert.match(String(r.result?.["error"]), /HTTP 401.*did not take effect/);
  assert.equal((await getConfig()).paperAutopilotEnabled, true);
});

test("an unreachable proxy (status 0) is FAILED for every proxied action", async () => {
  globalThis.fetch = (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch;
  for (const action of ["PAUSE_PAPER_AUTOPILOT", "REBUILD_PERFORMANCE", "REGENERATE_TRADER_COACH_REPORT",
    "GENERATE_NOTIFICATION_DIGEST", "RUN_REPLAY_DEMO", "RUN_DATA_IMPORT_DEMO", "UPDATE_NOTIFICATION_PREFERENCES",
    "UPDATE_PAPER_AUTOPILOT_SETTINGS"]) {
    const r = await performAdminAction({ action, payload: {} });
    assert.equal(r.status, "FAILED", action);
    assert.match(String(r.result?.["error"]), /no response/, action);
  }
  const ack = await performAdminAction({ action: "ACKNOWLEDGE_CRITICAL_NOTIFICATION", payload: { notificationId: "n1" } });
  assert.equal(ack.status, "FAILED");
});

test("a 2xx proxied action completes", async () => {
  calls.length = 0;
  stubFetch(200);
  const r = await performAdminAction({ action: "REBUILD_PERFORMANCE", payload: {} });
  assert.equal(r.status, "COMPLETED");
  assert.equal(r.severity, "INFO");
  assert.ok(calls[0]?.endsWith("/api/performance/ai-command-center/rebuild"));
});

test("forbidden, unknown, payload-forbidden and local actions keep their outcomes", async () => {
  stubFetch(200);
  const forbidden = await performAdminAction({ action: "ENABLE_LIVE_TRADING" });
  assert.equal(forbidden.status, "REJECTED");
  assert.equal(forbidden.severity, "CRITICAL");
  const unknown = await performAdminAction({ action: "MAKE_COFFEE" });
  assert.equal(unknown.status, "REJECTED");
  const keys = await performAdminAction({ action: "UPDATE_PAPER_AUTOPILOT_SETTINGS", payload: { paperOnly: false } });
  assert.equal(keys.status, "REJECTED");
  assert.equal(keys.severity, "CRITICAL");
  const noId = await performAdminAction({ action: "ACKNOWLEDGE_CRITICAL_NOTIFICATION", payload: {} });
  assert.equal(noId.status, "FAILED");
  const clear = await performAdminAction({ action: "CLEAR_DEMO_DATA" });
  assert.equal(clear.status, "COMPLETED");
  assert.equal(clear.liveTradingStatus, "DISABLED");
});
