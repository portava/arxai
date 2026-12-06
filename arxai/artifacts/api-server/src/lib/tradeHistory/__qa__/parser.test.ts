// MT5 trade-history import: one round trip is one trade, with the position's
// side, entry and exit; tab / semicolon exports parse; duplicate Time/Price
// columns in a statement map to open and close.
//
// Before: a Deals export imported every entry deal as a $0 trade and every exit
// deal with the reversed side ("in"/"out" were read as BUY/SELL when there was
// no Type column); a tab- or semicolon-delimited file found its header but
// imported nothing; a statement's second Time/Price columns were ignored, so
// every closed position looked open.
//
// Run: node --import tsx --test src/lib/tradeHistory/__qa__/parser.test.ts (CI: test:fast-unit)

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMT5CSV, parseMT5ExcelRows, parseMT5HTML } from "../parser.js";

const DEALS = [
  "Time,Deal,Symbol,Type,Direction,Volume,Price,Order,Commission,Swap,Profit,Balance,Comment",
  "2026.03.02 09:00:00,1001,EURUSD,buy,in,0.10,1.08000,5001,-0.70,0,0,10000,",
  "2026.03.02 09:30:00,1002,EURUSD,sell,out,0.10,1.08200,5002,-0.70,0,20.00,10018.60,[tp 1.08200]",
  "2026.03.02 10:00:00,1003,XAUUSD,sell,in,0.05,2050.00,5003,0,0,0,10018.60,",
  "2026.03.02 11:00:00,1004,XAUUSD,buy,out,0.05,2055.00,5004,0,-1.20,-25.00,9992.40,[sl 2055.00]",
  "2026.03.02 12:00:00,1005,,balance,,,,,,,500.00,10492.40,deposit",
].join("\n");

test("a Deals export yields one trade per round trip, with the position's side", () => {
  const r = parseMT5CSV(DEALS);
  assert.equal(r.ok, true);
  assert.equal(r.trades.length, 2, "before: 4 (two $0 entries + two reversed exits)");
  const [eu, xau] = r.trades;
  assert.deepEqual(
    [eu!.symbol, eu!.side, eu!.entryPrice, eu!.exitPrice, eu!.grossPnl, eu!.closeType, eu!.durationSeconds],
    ["EURUSD", "BUY", 1.08, 1.082, 20, "tp_hit", 1800],
  );
  assert.deepEqual(
    [xau!.symbol, xau!.side, xau!.entryPrice, xau!.exitPrice, xau!.netPnl, xau!.closeType],
    ["XAUUSD", "SELL", 2050, 2055, -26.2, "sl_hit"],
  );
  // MT5 times carry no zone; they parse as server-local, like before.
  assert.equal(xau!.openedAt?.getTime(), new Date("2026-03-02 10:00:00").getTime());
  assert.equal(xau!.closedAt?.getTime(), new Date("2026-03-02 11:00:00").getTime());
});

test("a partial close leaves the rest of the entry open for the next exit", () => {
  const r = parseMT5CSV([
    "Time,Deal,Symbol,Type,Direction,Volume,Price,Profit",
    "2026.03.02 09:00:00,1,EURUSD,buy,in,0.20,1.1000,0",
    "2026.03.02 09:10:00,2,EURUSD,sell,out,0.10,1.1010,10",
    "2026.03.02 09:20:00,3,EURUSD,sell,out,0.10,1.1020,20",
  ].join("\n"));
  assert.equal(r.trades.length, 2);
  assert.ok(r.trades.every((t) => t.side === "BUY" && t.entryPrice === 1.1));
});

test("without a Type column, in/out are not taken as sides", () => {
  const r = parseMT5CSV(["Time,Symbol,Direction,Volume,Price", "2026.03.02 09:00:00,EURUSD,out,0.1,1.1"].join("\n"));
  assert.equal(r.trades.length, 0, "before: imported as a SELL");
});

test("tab and semicolon exports parse like comma exports", () => {
  for (const d of ["\t", ";"]) {
    const r = parseMT5CSV(DEALS.split("\n").map((l) => l.split(",").join(d)).join("\n"));
    assert.equal(r.trades.length, 2, `delimiter ${JSON.stringify(d)} (before: 0)`);
  }
});

test("a positions table with repeated Time / Price reads the second pair as the close", () => {
  const html = `<html><title>Demo Broker</title><body>Demo account: 12345678<table>
    <tr><th>Time</th><th>Position</th><th>Symbol</th><th>Type</th><th>Volume</th><th>Price</th><th>S / L</th><th>T / P</th><th>Time</th><th>Price</th><th>Commission</th><th>Swap</th><th>Profit</th></tr>
    <tr><td>2026.03.02 09:00:00</td><td>7001</td><td>GBPUSD</td><td>buy</td><td>0.10</td><td>1.2700</td><td>1.2650</td><td>1.2800</td><td>2026.03.02 13:00:00</td><td>1.2800</td><td>-0.7</td><td>0</td><td>100.00</td></tr>
  </table></body></html>`;
  const r = parseMT5HTML(html);
  assert.equal(r.trades.length, 1);
  const t = r.trades[0]!;
  assert.deepEqual([t.side, t.entryPrice, t.exitPrice, t.stopLoss, t.takeProfit, t.closeType], ["BUY", 1.27, 1.28, 1.265, 1.28, "tp_hit"]);
  assert.equal(t.closedAt?.getTime(), new Date("2026-03-02 13:00:00").getTime());
  assert.ok(!t.flagReasons.includes("possibly_open_trade"), "before: every position looked open");
  assert.equal(r.accountLabel, "****5678");
  assert.equal(r.isLiveHint, false);
});

test("quoted cells with commas and quotes survive", () => {
  const r = parseMT5ExcelRows([
    ["Symbol", "Type", "Volume", "Price", "Comment"],
    ["EURUSD", "buy", 0.1, 1.1, 'say "hi", then close'],
  ]);
  assert.equal(r.trades.length, 1);
  assert.equal(r.trades[0]!.comment, 'say "hi", then close');
  assert.equal(r.trades[0]!.closeType, "manual");
});
