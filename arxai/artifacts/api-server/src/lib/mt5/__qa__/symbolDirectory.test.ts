// Symbol directory on a real database: freshness, asset-class derivation, the
// v1.50 enumeration mapper, the broker-symbol resolver (exact, synthetic
// shorthand, normalized, ambiguous, unknown), the shared-bridge directory
// owner, and the merged picker list. Read-only code; nothing is traded.
//
// Before: the picker matched an enumerated row to an approved market only by
// its broker string or display name, so a broker that reports "EURUSD" with a
// suffixed broker string ("EURUSD.s") had EURUSD shown as not enumerated and
// not tradeable.
//
// Run: pnpm --filter @workspace/api-server run test:symbol-directory-db

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";
import {
  db, usersTable, mt5ConnectionTable, arxSymbolSpecsTable, userMasterLiveAccessTable, arxMasterAccountConfigTable,
} from "@workspace/db";
import { ARX_FOCUS_MARKETS } from "@workspace/domain/market";
import {
  deriveSymbolFreshness, deriveSymbolCategory, deriveSpreadPoints, mapV150Enumeration, mapV150EnumEntryToSpecItem,
  parseSyntheticShorthand, matchSyntheticShorthand, listSymbolsForUser, resolveBrokerSymbol,
  resolveEffectiveSymbolOwnerId, SYMBOL_FRESH_WINDOW_MS, SYMBOL_MISSING_WINDOW_MS,
} from "../symbolDirectory.js";
import { resolveSymbolsForUser } from "../resolveSymbolsForUser.js";

const TAG = `qa-symdir-${process.pid}-${Date.now()}`;
const EMAILS = ["a", "b", "c"].map((x) => `${TAG}-${x}@example.test`);
let A = 0, B = 0, C = 0;
let masterConnId = 0, ownConnB = 0, myConfigId = 0;
let reactivate: number[] = [];

async function cleanup(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((r) => r.id);
  if (myConfigId) await db.delete(arxMasterAccountConfigTable).where(eq(arxMasterAccountConfigTable.id, myConfigId));
  if (reactivate.length) {
    await db.update(arxMasterAccountConfigTable).set({ isActive: true }).where(inArray(arxMasterAccountConfigTable.id, reactivate));
    reactivate = [];
  }
  if (!ids.length) return;
  await db.delete(arxSymbolSpecsTable).where(inArray(arxSymbolSpecsTable.userId, ids));
  await db.delete(userMasterLiveAccessTable).where(inArray(userMasterLiveAccessTable.userId, ids));
  await db.delete(mt5ConnectionTable).where(inArray(mt5ConnectionTable.userId, ids));
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
}

const ago = (ms: number) => new Date(Date.now() - ms);
const spec = (userId: number, symbol: string, o: Partial<typeof arxSymbolSpecsTable.$inferInsert> = {}) =>
  ({ userId, symbol, brokerSymbol: symbol, lastSeenAt: new Date(), tradeAllowed: true, ...o });

before(async () => {
  await cleanup();
  const users = await db.insert(usersTable)
    .values(EMAILS.map((email) => ({ email, name: email, role: "USER", isSystemUser: true })))
    .returning({ id: usersTable.id });
  [A, B, C] = users.map((u) => u.id) as [number, number, number];
  await db.insert(arxSymbolSpecsTable).values([
    spec(A, "EURUSD", { brokerSymbol: "EURUSD.s", displaySymbol: null, bid: 1.1, ask: 1.1002, point: 0.00001 }),
    spec(A, "Volatility 75 Index"),
    spec(A, "Volatility 75 (1s) Index", { tradeAllowed: false }),
    spec(A, "Volatility 10 Index"),
    spec(A, "Volatility 100 Index"),
    spec(A, "XAUUSD", { lastSeenAt: ago(10 * 60_000), category: "Precious" }),
    spec(A, "OLDSYM", { lastSeenAt: ago(2 * 60 * 60_000) }),
    spec(A, "NOBROKER", { brokerSymbol: null, displaySymbol: "No Broker Row" }),
    spec(A, "AUDNZD", { lastSeenAt: null, tradeAllowed: null, spreadPoints: 17 }),
  ]);
  [{ id: masterConnId }] = await db.insert(mt5ConnectionTable).values({ userId: A, connectionName: `${TAG} master` }).returning({ id: mt5ConnectionTable.id }) as [{ id: number }];
  [{ id: ownConnB }] = await db.insert(mt5ConnectionTable).values({ userId: B, connectionName: `${TAG} own` }).returning({ id: mt5ConnectionTable.id }) as [{ id: number }];
});
after(cleanup);

test("freshness: fresh within 5 min, stale within 1 h, missing after or when never seen", () => {
  const now = Date.now();
  assert.equal(deriveSymbolFreshness(null, now), "MISSING");
  assert.equal(deriveSymbolFreshness(new Date(now - SYMBOL_FRESH_WINDOW_MS), now), "FRESH");
  assert.equal(deriveSymbolFreshness(new Date(now - SYMBOL_FRESH_WINDOW_MS - 1), now), "STALE");
  assert.equal(deriveSymbolFreshness(new Date(now - SYMBOL_MISSING_WINDOW_MS), now), "STALE");
  assert.equal(deriveSymbolFreshness(new Date(now - SYMBOL_MISSING_WINDOW_MS - 1), now), "MISSING");
});

test("asset class is derived from the broker's own symbol, never invented", () => {
  const cases: Array<[string, string | null, string | null, string | null, string]> = [
    ["", null, null, null, "Other"],
    ["AUD Basket", null, null, null, "Baskets"],
    ["Volatility 75 Index", null, null, null, "Synthetics"],
    ["Step Index", null, null, null, "Synthetics"],
    ["Vol 75", null, null, null, "Synthetics"],
    ["Jump 50 DEX", null, null, null, "Synthetics"],
    ["US 500 Index", null, null, null, "Indices"],
    ["AAPL.OQ", null, null, null, "Stocks"],
    ["XAUUSD.s", null, null, null, "Metals"],
    ["Gold", null, null, null, "Metals"],
    ["Coffee", null, null, null, "Commodities"],
    ["UK Brent Oil", null, null, null, "Commodities"],
    ["XTIUSD", null, null, null, "Commodities"],
    ["BTCUSD", null, null, null, "Crypto"],
    ["LNKUSD", null, null, null, "Crypto"],
    ["Germany 40", null, null, null, "Indices"],
    ["EURUSD", null, null, null, "Forex Majors"],
    ["usdjpy.x", null, null, null, "Forex Majors"],
    ["EURGBP", null, null, null, "Forex Minors"],
    ["USDZAR", null, null, null, "Forex Minors"],
    ["ADS", null, "EUR", "EUR", "Stocks"],
    ["ADS", null, "EUR", "USD", "Other"],
    ["ABCDEF", null, null, null, "Other"],
  ];
  for (const [sym, disp, mc, pc, want] of cases) assert.equal(deriveSymbolCategory(sym, disp, mc, pc), want, sym);
});

test("spread in points: derived from bid/ask/point only when all are usable", () => {
  assert.equal(deriveSpreadPoints(1.1, 1.1002, 0.00001), 20);
  assert.equal(deriveSpreadPoints(null, 1.1, 0.00001), null);
  assert.equal(deriveSpreadPoints(1.1, 1.1, 0), null);
  assert.equal(deriveSpreadPoints(1.2, 1.1, 0.00001), null, "a crossed quote is not a spread");
});

test("v1.50 enumeration: maps numeric trade modes, drops nameless entries, explains untradable rows", () => {
  const items = mapV150Enumeration({
    symbols: [
      { symbol: "Volatility 75 Index", description: "Volatility 75", tradeMode: 4, tradable: true, selected: true, bid: 1, ask: 2, stopsLevel: 5 },
      { symbol: "Closed", tradeMode: 3, tradable: false },
      { symbol: "Off", tradeMode: 0, tradable: false },
      { symbol: "", tradeMode: 4 },
      { description: "no name" },
    ],
  });
  assert.equal(items.length, 3);
  assert.deepEqual(
    [items[0]!.tradeMode, items[0]!.marketOpen, items[0]!.tradeAllowed, items[0]!.visible, items[0]!.displaySymbol, items[0]!.stopsLevelPoints, items[0]!.reasonNotTradable],
    ["FULL", true, true, true, "Volatility 75", 5, null],
  );
  assert.deepEqual([items[1]!.tradeMode, items[1]!.marketOpen, items[1]!.reasonNotTradable], ["CLOSEONLY", false, "Symbol not tradable"]);
  assert.deepEqual([items[2]!.tradeMode, items[2]!.reasonNotTradable], ["DISABLED", "Trading disabled for this symbol"]);
  assert.deepEqual(mapV150Enumeration(null), []);
  const unknownMode = mapV150EnumEntryToSpecItem({ symbol: "X", tradeMode: 9 });
  assert.deepEqual([unknownMode.tradeMode, unknownMode.marketOpen, unknownMode.visible, unknownMode.tradeAllowed], [null, null, null, null]);
});

test("synthetic shorthand: exact base number, (1s) narrows, non-shorthand falls through", () => {
  assert.deepEqual(parseSyntheticShorthand("V75"), { base: 75, oneSecond: null });
  assert.deepEqual(parseSyntheticShorthand("v75 (1s)"), { base: 75, oneSecond: true });
  assert.deepEqual(parseSyntheticShorthand("V751s"), { base: 75, oneSecond: true }, "an unspaced 1s suffix still qualifies");
  assert.equal(parseSyntheticShorthand("V0"), null);
  assert.equal(parseSyntheticShorthand("EURUSD"), null);
  const inv = [
    { symbol: "Volatility 10 Index", brokerSymbol: null },
    { symbol: "x", brokerSymbol: "Volatility 100 Index" },
    { symbol: "Volatility 100 (1s) Index", brokerSymbol: null },
  ];
  assert.deepEqual(matchSyntheticShorthand("V10", inv)!.map((r) => r.symbol), ["Volatility 10 Index"]);
  assert.equal(matchSyntheticShorthand("V100", inv)!.length, 2);
  assert.deepEqual(matchSyntheticShorthand("V100 1s", inv)!.map((r) => r.symbol), ["Volatility 100 (1s) Index"]);
  assert.equal(matchSyntheticShorthand("GBPUSD", inv), null);
});

test("listing: hides symbols unseen for an hour unless asked, filters to tradable, derives missing fields", async () => {
  const shown = await listSymbolsForUser(A);
  assert.equal(shown.some((v) => v.symbol === "OLDSYM"), false);
  const all = await listSymbolsForUser(A, { includeStale: true });
  assert.equal(all.length, 9);
  const by = new Map(all.map((v) => [v.symbol, v]));
  assert.equal(by.get("OLDSYM")!.freshness, "MISSING");
  assert.equal(by.get("XAUUSD")!.freshness, "STALE");
  assert.equal(by.get("XAUUSD")!.category, "Precious", "a stored category wins over derivation");
  assert.equal(by.get("EURUSD")!.category, "Forex Majors");
  assert.equal(by.get("EURUSD")!.spreadPoints, 20);
  assert.equal(by.get("AUDNZD")!.spreadPoints, 17, "a reported spread is kept");
  assert.equal(by.get("AUDNZD")!.freshness, "FRESH", "no last-seen time falls back to the report time");
  const tradable = await listSymbolsForUser(A, { tradableOnly: true });
  assert.equal(tradable.some((v) => v.symbol === "AUDNZD" || v.symbol.includes("(1s)")), false);
  assert.deepEqual(await listSymbolsForUser(C), []);
});

test("resolver: exact broker, key or display match; never guesses between candidates; no default", async () => {
  const r = (q: string) => resolveBrokerSymbol(A, q);
  assert.deepEqual(await r("  "), { ok: false, reasonCode: "SYMBOL_NOT_FOUND", requested: "  " });
  const byBroker = await r("eurusd.S");
  assert.equal(byBroker.ok && byBroker.brokerSymbol, "EURUSD.s");
  const byKey = await r("EURUSD");
  assert.equal(byKey.ok && byKey.brokerSymbol, "EURUSD.s");
  const noBroker = await r("no broker row");
  assert.equal(!noBroker.ok && noBroker.reasonCode, "NO_BROKER_SYMBOL");

  const v75 = await r("V75");
  assert.equal(!v75.ok && v75.reasonCode, "SYMBOL_AMBIGUOUS", "standard and (1s) are different instruments");
  assert.equal(!v75.ok && v75.reasonCode === "SYMBOL_AMBIGUOUS" && v75.candidates.length, 2);
  const v75s = await r("V75 1s");
  assert.equal(v75s.ok && v75s.brokerSymbol, "Volatility 75 (1s) Index");
  const v10 = await r("v10");
  assert.equal(v10.ok && v10.brokerSymbol, "Volatility 10 Index", "V10 never collides with V100");

  const gold = await r("xau");
  assert.equal(gold.ok && gold.brokerSymbol, "XAUUSD", "normalized match finds a stale row too");
  const many = await r("Volatility");
  assert.equal(!many.ok && many.reasonCode, "SYMBOL_AMBIGUOUS");
  assert.deepEqual(await r("GBPJPY"), { ok: false, reasonCode: "SYMBOL_NOT_FOUND", requested: "GBPJPY" });
  assert.deepEqual(await resolveBrokerSymbol(C, "EURUSD"), { ok: false, reasonCode: "SYMBOL_NOT_FOUND", requested: "EURUSD" });
});

test("directory owner: own rows first; only an APPROVED shared-bridge user inherits the active master's directory", async () => {
  const active = await db.select({ id: arxMasterAccountConfigTable.id }).from(arxMasterAccountConfigTable).where(eq(arxMasterAccountConfigTable.isActive, true));
  reactivate = active.map((r) => r.id);
  if (reactivate.length) await db.update(arxMasterAccountConfigTable).set({ isActive: false }).where(inArray(arxMasterAccountConfigTable.id, reactivate));

  assert.deepEqual(await resolveEffectiveSymbolOwnerId(A), { ownerId: A, viaSharedMaster: false });
  assert.deepEqual(await resolveEffectiveSymbolOwnerId(B), { ownerId: B, viaSharedMaster: false }, "no access row");

  await db.insert(userMasterLiveAccessTable).values({ userId: B, approvedForMasterLive: true, masterLiveStatus: "PENDING" });
  assert.deepEqual(await resolveEffectiveSymbolOwnerId(B), { ownerId: B, viaSharedMaster: false }, "approved flag without APPROVED status");
  await db.update(userMasterLiveAccessTable).set({ masterLiveStatus: "APPROVED" }).where(eq(userMasterLiveAccessTable.userId, B));
  assert.deepEqual(await resolveEffectiveSymbolOwnerId(B), { ownerId: B, viaSharedMaster: false }, "no active master config");

  [{ id: myConfigId }] = await db.insert(arxMasterAccountConfigTable).values({ masterConnectionId: ownConnB, isActive: true, label: TAG }).returning({ id: arxMasterAccountConfigTable.id }) as [{ id: number }];
  assert.deepEqual(await resolveEffectiveSymbolOwnerId(B), { ownerId: B, viaSharedMaster: false }, "the master is the user's own bridge");

  await db.update(arxMasterAccountConfigTable).set({ masterConnectionId: masterConnId }).where(eq(arxMasterAccountConfigTable.id, myConfigId));
  assert.deepEqual(await resolveEffectiveSymbolOwnerId(B), { ownerId: A, viaSharedMaster: true });
  assert.deepEqual(await resolveEffectiveSymbolOwnerId(C), { ownerId: C, viaSharedMaster: false }, "not approved, not inherited");

  const shared = await resolveSymbolsForUser(B);
  const eur = shared.symbols.find((s) => s.symbol === "EURUSD")!;
  assert.equal(eur.source, "shared_bridge");
  assert.equal(shared.sourceSummary.sharedBridge, shared.enumerationStatus.count);
  assert.equal(shared.sourceSummary.enumerated, 0);
});

test("picker: the approved universe is always listed; enumerated rows overlay it honestly", async () => {
  const empty = await resolveSymbolsForUser(C);
  assert.equal(empty.symbols.length, ARX_FOCUS_MARKETS.length);
  assert.deepEqual(empty.warnings, ["BROKER_ENUMERATION_PENDING"]);
  assert.equal(empty.symbols.every((s) => s.source === "default" && !s.tradeable && s.executionRequiresBrokerConfirmation && s.freshness === "MISSING"), true);
  assert.deepEqual(empty.enumerationStatus, { available: false, count: 0, lastEnumeratedAt: null });

  const own = await resolveSymbolsForUser(A);
  const by = new Map(own.symbols.map((s) => [s.symbol, s]));
  assert.deepEqual(own.warnings, []);
  const eur = by.get("EURUSD")!;
  assert.deepEqual(
    [eur.source, eur.brokerSymbol, eur.tradeable, eur.market, eur.category],
    ["enumerated", "EURUSD.s", true, "forex", "Forex Majors"],
    "a suffixed broker string still matches its approved market by its key (before: default, not tradeable)",
  );
  assert.equal(by.get("V75")!.tradeable, true);
  assert.equal(by.get("V75_1S")!.tradeable, false, "reported untradable stays untradable");
  assert.equal(by.get("V75_1S")!.executionRequiresBrokerConfirmation, true);
  assert.deepEqual([by.get("XAUUSD")!.freshness, by.get("XAUUSD")!.category], ["STALE", "Metals"]);
  assert.equal(by.has("OLDSYM"), false, "a broker row outside the approved universe stays invisible");
  assert.equal(own.sourceSummary.enumerated + own.sourceSummary.defaults, ARX_FOCUS_MARKETS.length);
  assert.ok(own.enumerationStatus.lastEnumeratedAt);
});
