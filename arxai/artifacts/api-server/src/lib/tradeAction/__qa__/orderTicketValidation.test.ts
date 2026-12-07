// Trade-ticket validation, every order type. Pure: no DB, no bridge.
//
// Pins the rules the ticket preview, the pending-order draft and the open-trade
// route all share: lot bounds, the required stop, pending entry vs market,
// MT5 stop-limit ordering, minimum distances, SL/TP sides, and the advisory
// risk maths. A missing live price skips market-relative checks and says so;
// it never passes them silently.
//
// Run: node --import tsx --test src/lib/tradeAction/__qa__/orderTicketValidation.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { validateOrderTicket, type OrderTicketInput } from "../orderTicketValidation.js";

const base: OrderTicketInput = {
  orderType: "BUY_MARKET", lotSize: 0.1, currentPrice: 1.1,
  entryPrice: null, stopTriggerPrice: null, stopLimitPrice: null,
  stopLoss: null, takeProfit: null,
};
const v = (o: Partial<OrderTicketInput>) => validateOrderTicket({ ...base, ...o });

test("lot size: must be a positive finite number within the symbol and account bounds", () => {
  for (const lotSize of [0, -0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const r = v({ lotSize });
    assert.equal(r.ok, false);
    assert.equal(r.errors[0], "Lot size must be a positive number.");
  }
  assert.match(v({ lotSize: 0.001, minLotSize: 0.01 }).errors[0]!, /below symbol minimum \(0\.01\)/);
  assert.match(v({ lotSize: 5, maxLotSize: 1 }).errors[0]!, /above your account maximum \(1\)/);
  assert.equal(v({ lotSize: 0.01, minLotSize: 0.01, maxLotSize: 0.01 }).ok, true, "bounds are inclusive");
});

test("required stop loss: blocks when missing or not finite, passes when set", () => {
  assert.equal(v({ requireStopLoss: true }).errors[0], "A Stop Loss is required by your risk settings.");
  assert.equal(v({ requireStopLoss: true, stopLoss: Number.NaN }).ok, false);
  assert.equal(v({ requireStopLoss: true, stopLoss: 1.09 }).ok, true);
  assert.equal(v({ requireStopLoss: false }).ok, true, "optional when the rule is off");
});

test("market order: uses the live price, and with no price skips the side checks and says so", () => {
  const ok = v({ orderType: "BUY_MARKET", stopLoss: 1.09, takeProfit: 1.13, symbolPipSize: 0.0001 });
  assert.equal(ok.ok, true);
  assert.equal(ok.effectiveEntryPrice, 1.1);
  assert.equal(ok.dataUnavailable, false);
  assert.equal(ok.riskReward, 3);
  assert.equal(ok.slDistancePips, 100);
  assert.equal(ok.tpDistancePips, 300);

  for (const currentPrice of [null, Number.NaN]) {
    const blind = v({ orderType: "SELL_MARKET", currentPrice, stopLoss: 1.0, takeProfit: 1.2 });
    assert.equal(blind.ok, true, "a wrong-side stop cannot be judged without a price");
    assert.equal(blind.dataUnavailable, true);
    assert.equal(blind.effectiveEntryPrice, null);
    assert.match(blind.warnings[0]!, /Live market price unavailable/);
    assert.equal(blind.riskReward, null);
  }
});

test("stop loss and take profit must sit on the correct side of the entry", () => {
  assert.equal(v({ orderType: "BUY_MARKET", stopLoss: 1.1 }).errors[0], "Stop Loss must be BELOW the entry price for a BUY order.");
  assert.equal(v({ orderType: "BUY_MARKET", takeProfit: 1.1 }).errors[0], "Take Profit must be ABOVE the entry price for a BUY order.");
  assert.equal(v({ orderType: "SELL_MARKET", stopLoss: 1.09 }).errors[0], "Stop Loss must be ABOVE the entry price for a SELL order.");
  assert.equal(v({ orderType: "SELL_MARKET", takeProfit: 1.11 }).errors[0], "Take Profit must be BELOW the entry price for a SELL order.");
  const sell = v({ orderType: "SELL_MARKET", stopLoss: 1.11, takeProfit: 1.08 });
  assert.equal(sell.ok, true);
  assert.equal(sell.riskReward, 2);
});

test("limit and stop entries: required, and on the right side of the market", () => {
  assert.equal(v({ orderType: "BUY_LIMIT" }).errors[0], "Pending orders require an Entry Price.");
  const cases: Array<[OrderTicketInput["orderType"], number, string | null]> = [
    ["BUY_LIMIT", 1.1, "Buy Limit entry must be BELOW the current market price."],
    ["BUY_LIMIT", 1.09, null],
    ["SELL_LIMIT", 1.1, "Sell Limit entry must be ABOVE the current market price."],
    ["SELL_LIMIT", 1.11, null],
    ["BUY_STOP", 1.1, "Buy Stop entry must be ABOVE the current market price."],
    ["BUY_STOP", 1.11, null],
    ["SELL_STOP", 1.1, "Sell Stop entry must be BELOW the current market price."],
    ["SELL_STOP", 1.09, null],
  ];
  for (const [orderType, entryPrice, err] of cases) {
    const r = v({ orderType, entryPrice });
    assert.equal(r.errors[0] ?? null, err, `${orderType} @ ${entryPrice}`);
    assert.equal(r.effectiveEntryPrice, entryPrice);
  }
});

test("a pending order with no live price skips placement checks but still checks SL/TP against its own entry", () => {
  const r = v({ orderType: "BUY_LIMIT", currentPrice: null, entryPrice: 1.2, stopLoss: 1.25, minPendingDistance: 0.01 });
  assert.equal(r.dataUnavailable, true);
  assert.match(r.warnings[0]!, /pending-order placement checks skipped/);
  assert.deepEqual(r.errors, ["Stop Loss must be BELOW the entry price for a BUY order."]);
});

test("stop-limit: trigger and limit are required; MT5 ordering is strict in both directions", () => {
  const missing = v({ orderType: "BUY_STOP_LIMIT" });
  assert.deepEqual(missing.errors, [
    "Stop-limit orders require a Stop Trigger Price.",
    "Stop-limit orders require a Stop-Limit Price.",
  ]);
  assert.equal(missing.effectiveEntryPrice, null);

  const buyOk = v({ orderType: "BUY_STOP_LIMIT", stopTriggerPrice: 1.12, stopLimitPrice: 1.115, stopLoss: 1.105, takeProfit: 1.14 });
  assert.equal(buyOk.ok, true);
  assert.equal(buyOk.effectiveEntryPrice, 1.115, "the limit price is the fill price");
  assert.match(v({ orderType: "BUY_STOP_LIMIT", stopTriggerPrice: 1.09, stopLimitPrice: 1.08 }).errors[0]!, /trigger must be ABOVE the current ask/);
  assert.match(v({ orderType: "BUY_STOP_LIMIT", stopTriggerPrice: 1.12, stopLimitPrice: 1.12 }).errors[0]!, /STRICTLY BELOW the trigger/);

  const sellOk = v({ orderType: "SELL_STOP_LIMIT", stopTriggerPrice: 1.08, stopLimitPrice: 1.085, stopLoss: 1.095, takeProfit: 1.06 });
  assert.equal(sellOk.ok, true);
  assert.match(v({ orderType: "SELL_STOP_LIMIT", stopTriggerPrice: 1.11, stopLimitPrice: 1.12 }).errors[0]!, /trigger must be BELOW the current bid/);
  assert.match(v({ orderType: "SELL_STOP_LIMIT", stopTriggerPrice: 1.08, stopLimitPrice: 1.08 }).errors[0]!, /STRICTLY ABOVE the trigger/);
});

test("minimum pending distance is measured from the entry, or from the trigger for stop-limits", () => {
  assert.match(v({ orderType: "BUY_LIMIT", entryPrice: 1.0995, minPendingDistance: 0.001 }).errors[0]!, /too close to market \(0\.00050 < min 0\.00100\)/);
  assert.equal(v({ orderType: "BUY_LIMIT", entryPrice: 1.098, minPendingDistance: 0.001 }).ok, true);
  assert.match(v({ orderType: "BUY_STOP_LIMIT", stopTriggerPrice: 1.1005, stopLimitPrice: 1.0, minPendingDistance: 0.001 }).errors[0]!, /too close to market/);
  assert.equal(v({ orderType: "BUY_MARKET", minPendingDistance: 10 }).ok, true, "never applied to market orders");
});

test("minimum stop distance blocks a stop that is too tight; reward and pips stay advisory", () => {
  const tight = v({ orderType: "BUY_MARKET", stopLoss: 1.0998, minStopDistance: 0.0005 });
  assert.match(tight.errors[0]!, /Stop Loss is too close to entry \(0\.00020 < min 0\.00050\)/);
  const noPip = v({ orderType: "BUY_MARKET", stopLoss: 1.09, takeProfit: 1.105, symbolPipSize: 0 });
  assert.equal(noPip.ok, true);
  assert.equal(noPip.riskReward, 0.5, "a poor reward:risk is reported, never blocked here");
  assert.equal(noPip.slDistancePips, null, "no pip size, no pip distance");
  const tpOnly = v({ orderType: "BUY_MARKET", takeProfit: 1.12 });
  assert.equal(tpOnly.riskReward, null, "no stop, no ratio");
  assert.ok(Math.abs(tpOnly.rewardPriceUnits! - 0.02) < 1e-12);
});
