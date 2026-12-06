// Trader Coach performance numbers count real trades and real decisions — real DB.
//
// 1. "Closed" was every paper order that is not OPEN, so a CANCELLED booking
//    (it lost an idempotency race and never traded) counted as a closed 0-P&L
//    trade and dragged the win rate down.
// 2. decisionToWinRate divided winning TRADES by traded DECISIONS, so a
//    decision traded twice could push it past 100%.
//
// Run: pnpm --filter @workspace/api-server run test:coach-win-rate-basis
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import { db, paperOrdersTable, tradeDecisionLogsTable, usersTable } from "@workspace/db";
import { generateCoachReport } from "../coach.js";

const EMAIL = "qa+coach-basis@arx.test";
let userId = 0;

async function cleanup(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL))).map((u) => u.id);
  if (!ids.length) return;
  await db.delete(paperOrdersTable).where(inArray(paperOrdersTable.userId, ids));
  await db.delete(tradeDecisionLogsTable).where(inArray(tradeDecisionLogsTable.userId, ids));
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
}

before(async () => {
  await cleanup();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "coach basis", role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  userId = u!.id;
  const [d1, d2] = await db.insert(tradeDecisionLogsTable).values([
    { userId, symbol: "EURUSD" },
    { userId, symbol: "GBPUSD" },
  ]).returning({ id: tradeDecisionLogsTable.id });
  const order = (o: { symbol: string; status: string; profitLoss: number; decisionId?: number }) => ({
    userId, paperAccountId: -9101, direction: "BUY", entryPrice: 1.1, stopLoss: 1.09, takeProfit: 1.12, ...o,
  });
  await db.insert(paperOrdersTable).values([
    order({ symbol: "EURUSD", status: "CLOSED_TP", profitLoss: 10, decisionId: d1!.id }),
    order({ symbol: "EURUSD", status: "CLOSED_TP", profitLoss: 12, decisionId: d1!.id }), // same decision traded twice
    order({ symbol: "GBPUSD", status: "CLOSED_SL", profitLoss: -5, decisionId: d2!.id }),
    order({ symbol: "GBPUSD", status: "CANCELLED", profitLoss: 0 }),                       // never traded
    order({ symbol: "EURUSD", status: "OPEN", profitLoss: 0 }),
  ]);
});

after(cleanup);

test("a cancelled booking is not a closed trade and does not dilute the win rate", async () => {
  const r = await generateCoachReport({ userId, persist: false });
  assert.equal(r.performanceSummary.totalTrades, 5);
  assert.equal(r.performanceSummary.closedTrades, 3, "two TP + one SL; the CANCELLED booking never traded");
  assert.equal(r.performanceSummary.winRate, 66.67);
  assert.equal(r.performanceSummary.netPnl, 17);
  assert.match(r.coachingSummary, /2W\/1L on 3 closed trades, win rate 66\.67%/);
});

test("decision-to-win rate counts decisions, so one decision traded twice cannot exceed 100%", async () => {
  const r = await generateCoachReport({ userId, persist: false });
  assert.equal(r.performanceSummary.decisionToWinRate, 50, "1 of 2 traded decisions won");
});
