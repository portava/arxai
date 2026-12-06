// A SYMBOL kill switch covers its instrument under any spelling, and the paper
// autopilot's post-loss cooldown follows its own losses only — every loss —
// real DB.
//
// 1. killSwitchGate compared the switch's symbol with the traded symbol by
//    letter case only: a switch armed on "V75" did not halt an agent trading
//    "Volatility 75 Index" or "R_75", nor one on EURUSD the broker's "EURUSDm".
// 2. The autopilot applied its post-loss cooldown only inside the "debrief
//    created" branch, so a loss whose debrief already existed or failed set no
//    cooldown; and its monitor settles every account, so another trader's loss
//    paused the autopilot on that symbol.
//
// Run: pnpm --filter @workspace/api-server run test:kill-switch-cooldown-db
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";
import { db, selfTradeKillSwitchesTable } from "@workspace/db";
import { assertAgentNotKilled } from "../killSwitchGate.js";
import { postLossCooldownClosures } from "../../paperAutopilot/autopilotService.js";

const REASON = "qa-kill-switch-spelling";
let parked: number[] = [];

before(async () => {
  await db.delete(selfTradeKillSwitchesTable).where(like(selfTradeKillSwitchesTable.reason, `${REASON}%`));
  // Park any switch another suite left engaged so the controls below are real.
  parked = (await db.select({ id: selfTradeKillSwitchesTable.id }).from(selfTradeKillSwitchesTable)
    .where(eq(selfTradeKillSwitchesTable.engaged, true))).map((r) => r.id);
  if (parked.length) await db.update(selfTradeKillSwitchesTable).set({ engaged: false }).where(inArray(selfTradeKillSwitchesTable.id, parked));
  await db.insert(selfTradeKillSwitchesTable).values([
    { scope: "SYMBOL", scopeRef: "V75", engaged: true, reason: `${REASON} v75` },
    { scope: "SYMBOL", scopeRef: "EURUSD", engaged: true, reason: `${REASON} eurusd` },
  ]);
});

after(async () => {
  await db.delete(selfTradeKillSwitchesTable).where(like(selfTradeKillSwitchesTable.reason, `${REASON}%`));
  if (parked.length) await db.update(selfTradeKillSwitchesTable).set({ engaged: true }).where(inArray(selfTradeKillSwitchesTable.id, parked));
});

const agent = { agentId: 9101, agentKey: "qa-agent" };

test("a SYMBOL switch on V75 halts the same instrument under its other names", async () => {
  for (const symbol of ["V75", "Volatility 75 Index", "R_75", "volatility 75 index"]) {
    const v = await assertAgentNotKilled({ ...agent, symbol });
    assert.equal(v.killed, true, symbol);
    assert.equal(v.scope, "SYMBOL");
  }
});

// (EURUSDc / EURUSDi follow once the shared suffix rule from PR #239 lands.)
test("a SYMBOL switch on EURUSD halts the broker-suffixed EURUSDm", async () => {
  for (const symbol of ["EURUSDm", "eurusdm", "eurusd"]) {
    assert.equal((await assertAgentNotKilled({ ...agent, symbol })).killed, true, symbol);
  }
});

test("control: other instruments are not halted", async () => {
  for (const symbol of ["GBPUSD", "Volatility 25 1s Index", "XAUUSD"]) {
    assert.equal((await assertAgentNotKilled({ ...agent, symbol })).killed, false, symbol);
  }
});

type Closure = Parameters<typeof postLossCooldownClosures>[0][number];
const closure = (over: Partial<Closure>): Closure => ({
  paperOrderId: 1, decisionId: null, symbol: "Volatility 75 Index", direction: "BUY",
  userId: 7, strategyId: "build_ee_paper_execution", hit: "SL", exitPrice: 1, pnl: -10,
  outcome: "LOSS", pnlUnavailableReason: null, ...over,
});

test("every autopilot loss sets the cooldown, whether or not its debrief was written", () => {
  const out = postLossCooldownClosures([
    closure({ paperOrderId: 1, bbStatus: "created" }),
    closure({ paperOrderId: 2, bbStatus: "skipped_already_exists" }),
    closure({ paperOrderId: 3 }), // debrief threw: no status
  ], 7);
  assert.deepEqual(out.map((c) => c.paperOrderId), [1, 2, 3]);
});

test("another account's loss, a manual trade, or a win never sets the autopilot cooldown", () => {
  const out = postLossCooldownClosures([
    closure({ paperOrderId: 4, userId: 8, bbStatus: "created" }),
    closure({ paperOrderId: 5, strategyId: null, bbStatus: "created" }),
    closure({ paperOrderId: 6, outcome: "WIN", pnl: 10, hit: "TP", bbStatus: "created" }),
    closure({ paperOrderId: 7, outcome: "BREAK_EVEN", pnl: 0, bbStatus: "created" }),
  ], 7);
  assert.deepEqual(out, []);
});
