// Environment checklist reports presence only, never values. Run in test:fast-unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeEnvChecklist, summarizeEnvChecklist } from "../envChecklist.js";

test("presence is a boolean; values are never returned", () => {
  const items = computeEnvChecklist({ NODE_ENV: "production", DATABASE_URL: "postgres://secret@host/db", SESSION_SECRET: "", PORT: "8080" });
  const db = items.find((i) => i.varName === "DATABASE_URL")!;
  assert.equal(db.present, true);
  assert.equal(items.find((i) => i.varName === "SESSION_SECRET")!.present, false, "empty string is absent");
  assert.ok(!JSON.stringify(items).includes("postgres://secret"));
  for (const i of items) assert.deepEqual(Object.keys(i).sort(), ["note", "present", "required", "scope", "varName"]);
});

test("summary lists missing required/optional, counts by scope and flags the legacy bridge token", () => {
  const items = computeEnvChecklist({ NODE_ENV: "test", PORT: "1", MT5_BRIDGE_TOKEN: "x", OPENAI_API_KEY: "k" });
  const s = summarizeEnvChecklist(items);
  assert.deepEqual(s.missingRequired.sort(), ["DATABASE_URL", "SESSION_SECRET"]);
  assert.ok(s.missingOptional.includes("TWELVEDATA_API_KEY"));
  assert.equal(s.presentCount, 4);
  assert.equal(s.total, items.length);
  assert.equal(s.presentByScope.core, 2);
  assert.equal(s.presentByScope.bridge, 1);
  assert.equal(s.presentByScope.ai, 1);
  assert.equal(s.legacyBridgeTokenPresent, true);
  assert.equal(typeof s.liveMasterSwitchEnabled, "boolean");
  assert.equal(summarizeEnvChecklist(computeEnvChecklist({})).legacyBridgeTokenPresent, false);
});
