// Account live posture wording (pure; same resolver as /api/me/account-mode).
// Run in test:fast-unit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountPostureFrom, unknownAccountPosture, ACCOUNT_POSTURE_SOURCE, type AccountPostureReads } from "../livePosture.js";

const AT = new Date("2026-12-06T10:15:00Z");
function reads(o: { mode?: AccountPostureReads["accountShell"]["tradingMode"]; status?: string; armed?: boolean | null; master?: boolean;
  lbe?: boolean; hold?: string | null; review?: number | boolean } = {}): AccountPostureReads {
  return {
    accountShell: { tradingMode: o.mode ?? "LIVE", tradingStatus: o.status ?? "ACTIVE",
      notes: { sharedMasterAccountAssigned: o.master ?? true, needsReviewItems: o.review ?? 0 } },
    arming: o.armed === null ? null : { isArmed: o.armed ?? true },
    switches: { liveBrokerExecution: { enabled: o.lbe ?? true, envEnabled: o.lbe ?? true, operatorArmed: o.lbe ?? true } } as AccountPostureReads["switches"],
    liveEntryHoldReason: o.hold ?? null,
  };
}

test("armed, active, attached, switch on → LIVE_ARMED", () => {
  const p = accountPostureFrom(reads(), AT);
  assert.equal(p.state, "LIVE_ARMED");
  assert.equal(p.currentAccountMode, "LIVE_SHARED");
  assert.equal(p.liveExecutionArmed, true);
  assert.equal(p.source, ACCOUNT_POSTURE_SOURCE);
  assert.equal(p.checkedAt, AT.toISOString());
  assert.match(p.plainEnglish, /Trading Permission card/);
});

test("armed but blocked (master switch off, hold reason, paused account, no master) → LIVE_BLOCKED", () => {
  assert.equal(accountPostureFrom(reads({ lbe: false }), AT).state, "LIVE_BLOCKED");
  assert.equal(accountPostureFrom(reads({ hold: "Weekend: market closed" }), AT).state, "LIVE_BLOCKED");
  assert.equal(accountPostureFrom(reads({ mode: "DISABLED" }), AT).state, "LIVE_BLOCKED");
  assert.equal(accountPostureFrom(reads({ status: "SUSPENDED" }), AT).state, "LIVE_BLOCKED");
  assert.equal(accountPostureFrom(reads({ master: false }), AT).state, "LIVE_BLOCKED");
});

test("not armed → NOT_LIVE, whatever the trading mode", () => {
  for (const mode of ["DEMO", "SIMULATED", "LIVE", "DISABLED"] as const) {
    const p = accountPostureFrom(reads({ armed: false, mode }), AT);
    assert.equal(p.state, "NOT_LIVE", mode);
    assert.equal(p.liveExecutionArmed, false);
  }
  assert.equal(accountPostureFrom(reads({ armed: null }), AT).state, "NOT_LIVE");
  assert.equal(accountPostureFrom(reads({ armed: false, mode: "SIMULATED" }), AT).currentAccountMode, "PAPER");
});

test("an unreadable account is UNKNOWN — never paper, never live", () => {
  const u = unknownAccountPosture(AT);
  assert.equal(u.state, "UNKNOWN");
  assert.equal(u.currentAccountMode, null);
  assert.equal(u.liveExecutionArmed, null);
  assert.match(u.plainEnglish, /could not be read/);
});
