// One-letter broker account suffixes (EURUSDm, EURUSDc, EURUSDi) name the same
// instrument as the bare pair.
//
// The old rule matched `[mciM]` AFTER the token was uppercased, so only "M"
// was ever stripped: a cent-account position on EURUSDc was "EURUSDC", a
// different instrument to every caller that compares symbols. And it stripped
// the last letter of any longer word (PLATINUM → PLATINU).
//
// Run: pnpm --filter @workspace/api-server run test:instruments
// (The governed-position case is in positions/__qa__/governedPositionVenue.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeSymbol } from "../index.js";
import { sameChartSymbol } from "../../chart/chartAlertPositions.js";

test("c and i account suffixes are stripped from currency and metal pairs, in either case", () => {
  for (const s of ["EURUSDc", "EURUSDi", "EURUSDC", "eurusdi", "EUR/USDc", "EURUSDm"]) {
    assert.equal(normalizeSymbol(s), "EURUSD", s);
  }
  assert.equal(normalizeSymbol("XAUUSDc"), "XAUUSD");
  assert.equal(normalizeSymbol("GBPJPYi"), "GBPJPY");
});

test("longer names keep their last letter", () => {
  assert.equal(normalizeSymbol("PLATINUM"), "PLATINUM");
  assert.equal(normalizeSymbol("PALLADIUM"), "PALLADIUM");
  assert.equal(normalizeSymbol("ALUMINIUM"), "ALUMINIUM");
});

test("a USDC-quoted market is not turned into the USD pair; m still strips from crypto", () => {
  assert.equal(normalizeSymbol("BTCUSDC"), "BTCUSDC");
  assert.equal(normalizeSymbol("ETHUSDC"), "ETHUSDC");
  assert.equal(normalizeSymbol("BTCUSDm"), "BTCUSD");
});

test("the EURUSD chart sees a position on EURUSDc", () => {
  assert.equal(sameChartSymbol("EURUSD", "EURUSDc"), true);
  assert.equal(sameChartSymbol("EURUSD", "EURUSDi"), true);
  assert.equal(sameChartSymbol("EURUSD", "GBPUSDc"), false);
});
