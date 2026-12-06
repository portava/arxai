// A failed history read must not be reported as a clean history.
//
// getBehaviorProtection fails open (no signals) when its reads throw. It used to
// answer "Nothing in your recent activity stands out. Trade your plan." — the
// same words as a real, clean check. The history read is forced to throw.
//
// Run: listed in test:fast-unit
process.env.DATABASE_URL ??= "postgres://qa:qa@127.0.0.1:1/offline_never_connects";
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const { db } = await import("@workspace/db");
const { getBehaviorProtection } = await import("../behaviorProtection.js");

test("an unreadable history says no check was made, not that nothing stands out", async () => {
  const sel = mock.method(db, "select", () => { throw new Error("history unreadable (qa)"); });
  const r = await getBehaviorProtection(1, { isInvestor: false }).finally(() => sel.mock.restore());
  assert.equal(r.applicable, true);
  assert.equal(r.hasSignals, false);
  assert.doesNotMatch(r.summary, /Nothing in your recent activity stands out/);
  assert.match(r.summary, /could not be read/);
});

test("investors still get the not-applicable answer without any read", async () => {
  const r = await getBehaviorProtection(1, { isInvestor: true });
  assert.equal(r.applicable, false);
});
