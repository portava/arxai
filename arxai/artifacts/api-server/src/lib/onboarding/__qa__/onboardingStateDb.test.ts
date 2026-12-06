// Onboarding progress service against a real DB (per-user rows; acks never
// touch live-trading state). Run: pnpm --filter @workspace/api-server run test:onboarding-state-db
import { test } from "node:test";
import assert from "node:assert/strict";
import { db, usersTable } from "@workspace/db";
import {
  getOrCreateProgress, getStatus, startOnboarding, completeStep, skipStep,
  completeOnboarding, resetOnboarding, acknowledge, listEvents,
} from "../state.js";
import { ONBOARDING_STEPS, REQUIRED_ACK_KEYS } from "../steps.js";

async function user(email: string): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email, name: "O", role: "USER" }).returning();
  return u!.id;
}

test("one progress row per user; start → steps → complete; skip refuses required steps", async () => {
  const a = await user("onb.a@test.local");
  const b = await user("onb.b@test.local");
  const pa = await getOrCreateProgress(a);
  assert.equal((await getOrCreateProgress(a)).id, pa.id);
  assert.notEqual((await getOrCreateProgress(b)).id, pa.id);

  const started = await startOnboarding(a);
  assert.equal(started.status, "IN_PROGRESS");
  assert.equal(started.currentStep, ONBOARDING_STEPS[0]!.step_id);

  await assert.rejects(skipStep(a, "welcome"), /STEP_REQUIRED/);
  await assert.rejects(completeStep(a, "nope"), /UNKNOWN_STEP/);
  const optional = ONBOARDING_STEPS.find((s) => !s.required)!;
  const sk = await skipStep(a, optional.step_id);
  assert.ok((sk.skippedSteps as string[]).includes(optional.step_id));

  let last = sk;
  for (const s of ONBOARDING_STEPS) if (s.step_id !== optional.step_id) last = await completeStep(a, s.step_id);
  assert.equal(last.status, "COMPLETED");
  assert.equal(last.walkthroughCompleted, true);
  assert.equal((await getStatus(a)).nextStep, null);
  assert.equal((await getStatus(b)).nextStep, ONBOARDING_STEPS[0]!.step_id, "user B is untouched");

  const reset = await resetOnboarding(a);
  assert.equal(reset.status, "NOT_STARTED");
  assert.deepEqual(reset.completedSteps, []);
  const done = await completeOnboarding(a);
  assert.equal(done.status, "COMPLETED");
  const events = await listEvents(a);
  assert.ok(events.some((e) => e.eventType === "RESET"));
  assert.ok(events.length >= 5);
});

test("acknowledgements are stored per key; unknown keys are refused", async () => {
  const c = await user("onb.c@test.local");
  const key = REQUIRED_ACK_KEYS[0]!;
  const row = await acknowledge(c, key);
  assert.equal((row as Record<string, unknown>)[key], true);
  await assert.rejects(acknowledge(c, "canPlaceTrades" as typeof key), /UNKNOWN_ACK/);
});
