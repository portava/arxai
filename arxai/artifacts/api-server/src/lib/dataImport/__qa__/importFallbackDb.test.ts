// Imported-candle fallback reads only this market's clean imports — real DB.
//
// 1. readImportedFallback took the newest N candles across EVERY symbol and
//    timeframe, then filtered: a later import of another market crowded this
//    one out (the fallback came back empty).
// 2. It returned candles from PARTIAL imports, though the import list only
//    marks clean IMPORTED sets as usable for the fallback.
// 3. It returned newest-first, with duplicate times when two imports overlap.
// 4. Validation accepted zero and negative prices.
//
// Run: pnpm --filter @workspace/api-server run test:data-import-fallback-db
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { inArray, like } from "drizzle-orm";
import { db, dataImportsTable, importedCandlesTable, dataImportLogsTable } from "@workspace/db";
import { readImportedFallback, runImport } from "../service.js";
import { validateAndNormalize } from "../validate.js";

const PREFIX = "QAFB_";
const BASE = Date.UTC(2026, 0, 5, 0, 0, 0);
const M5 = 300_000;

function candles(n: number, startMs: number, price = 100) {
  return Array.from({ length: n }, (_, i) => ({ time: startMs + i * M5, open: price, high: price + 1, low: price - 1, close: price }));
}

async function cleanup(): Promise<void> {
  const ids = (await db.select({ id: dataImportsTable.importId }).from(dataImportsTable)
    .where(like(dataImportsTable.symbol, `${PREFIX}%`))).map((r) => r.id);
  if (!ids.length) return;
  await db.delete(importedCandlesTable).where(inArray(importedCandlesTable.importId, ids));
  await db.delete(dataImportLogsTable).where(inArray(dataImportLogsTable.importId, ids));
  await db.delete(dataImportsTable).where(inArray(dataImportsTable.importId, ids));
}

before(cleanup);
after(cleanup);

test("a later import of another market does not crowd this market out of the fallback", async () => {
  const a = await runImport({ symbol: `${PREFIX}A`, timeframe: "M5", source: "JSON", candles: candles(10, BASE) });
  assert.equal(a.status, "IMPORTED");
  const b = await runImport({ symbol: `${PREFIX}B`, timeframe: "M5", source: "JSON", candles: candles(300, BASE + 100 * M5) });
  assert.equal(b.status, "IMPORTED");
  const rows = await readImportedFallback(`${PREFIX}A`, "M5", 200);
  assert.equal(rows.length, 10);
});

test("candles from a PARTIAL import are not served as fallback", async () => {
  const bad = { time: BASE + 50 * M5, open: 100, high: 99, low: 101, close: 100 };
  const p = await runImport({ symbol: `${PREFIX}C`, timeframe: "M5", source: "JSON", candles: [...candles(8, BASE), bad] });
  assert.equal(p.status, "PARTIAL");
  assert.equal((await readImportedFallback(`${PREFIX}C`, "M5", 200)).length, 0);
});

test("fallback is oldest-first and the newest import wins an overlapping candle time", async () => {
  await runImport({ symbol: `${PREFIX}D`, timeframe: "M5", source: "JSON", candles: candles(6, BASE, 100) });
  await runImport({ symbol: `${PREFIX}D`, timeframe: "M5", source: "JSON", candles: candles(6, BASE + 3 * M5, 200) });
  const rows = await readImportedFallback(`${PREFIX}D`, "M5", 200);
  assert.equal(rows.length, 9, "6 + 6 candles, 3 overlapping times");
  const times = rows.map((r) => r.t);
  assert.deepEqual(times, [...times].sort((x, y) => x - y));
  assert.equal(new Set(times).size, times.length);
  assert.deepEqual(rows.map((r) => r.c), [100, 100, 100, 200, 200, 200, 200, 200, 200]);
  assert.equal(rows.every((r) => r.liveQuote === false && r.source === "IMPORTED"), true);
});

test("the limit keeps the most recent candles", async () => {
  const rows = await readImportedFallback(`${PREFIX}D`, "M5", 4);
  assert.deepEqual(rows.map((r) => r.t), [5, 6, 7, 8].map((i) => BASE + i * M5));
});

test("zero and negative prices are rejected as invalid OHLC", () => {
  const v = validateAndNormalize([
    { time: BASE, open: 0, high: 0, low: 0, close: 0 },
    { time: BASE + M5, open: -2, high: -1, low: -3, close: -2 },
    { time: BASE + 2 * M5, open: 1, high: 2, low: 0.5, close: 1.5 },
  ], "M5");
  assert.equal(v.candles.length, 1);
  assert.equal(v.quality.invalidOhlcCount, 2);
  assert.equal(v.quality.status, "DEGRADED");
});
