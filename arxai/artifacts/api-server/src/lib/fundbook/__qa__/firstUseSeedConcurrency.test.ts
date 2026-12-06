// Fund Book first-use seeding must survive concurrent callers — real DB.
//
// ensurePools() and ensureTierState() read, then insert what is missing. On a
// fresh install the Fund Book pages call them from several requests at once
// (GET /api/admin/capital/settings alone runs three in parallel), and every
// caller but the first failed on the unique index (strategy_pools_key_uidx,
// strategy_pool_nav_pool_uidx, fund_book_pool_tier_state_pool_uidx) → HTTP 500.
//
// The test snapshots the three seed tables, empties them, races the seeders,
// and restores the original rows afterwards.
//
// Run: pnpm --filter @workspace/api-server run test:fundbook-first-use-seed
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { db, fundBookPoolTierStateTable, strategyPoolNavTable, strategyPoolsTable } from "@workspace/db";
import { ensurePools } from "../navEngine.js";
import { ensureTierState } from "../tierEngine.js";
import { getCapitalSettings, listSpeedTiers } from "../capitalMovements.js";

type Snap = {
  pools: (typeof strategyPoolsTable.$inferSelect)[];
  nav: (typeof strategyPoolNavTable.$inferSelect)[];
  tiers: (typeof fundBookPoolTierStateTable.$inferSelect)[];
};
let snap: Snap;

async function emptySeeds(): Promise<void> {
  await db.delete(fundBookPoolTierStateTable);
  await db.delete(strategyPoolNavTable);
  await db.delete(strategyPoolsTable);
}

before(async () => {
  snap = {
    pools: await db.select().from(strategyPoolsTable),
    nav: await db.select().from(strategyPoolNavTable),
    tiers: await db.select().from(fundBookPoolTierStateTable),
  };
});

after(async () => {
  await emptySeeds();
  if (snap.pools.length) await db.insert(strategyPoolsTable).values(snap.pools);
  if (snap.nav.length) await db.insert(strategyPoolNavTable).values(snap.nav);
  if (snap.tiers.length) await db.insert(fundBookPoolTierStateTable).values(snap.tiers);
});

test("six concurrent ensurePools() on an empty install all succeed and seed each pool once", async () => {
  await emptySeeds();
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => ensurePools()));
  const failed = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason).slice(0, 160));
  assert.deepEqual(failed, []);
  const pools = await db.select().from(strategyPoolsTable);
  const nav = await db.select().from(strategyPoolNavTable);
  assert.ok(pools.length >= 1);
  assert.equal(new Set(pools.map((p) => p.poolKey)).size, pools.length, "one row per pool key");
  assert.deepEqual(nav.map((n) => n.strategyPoolId).sort(), pools.map((p) => p.id).sort(), "one CURRENT NAV row per pool");
  for (const r of results) assert.equal((r as PromiseFulfilledResult<unknown[]>).value.length, pools.length);
});

test("concurrent ensureTierState() for one pool all return the same row", async () => {
  const [pool] = await ensurePools();
  await db.delete(fundBookPoolTierStateTable);
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => ensureTierState(pool!.id)));
  const failed = results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason).slice(0, 160));
  assert.deepEqual(failed, []);
  const ids = new Set(results.map((r) => (r as PromiseFulfilledResult<{ id: number }>).value.id));
  assert.equal(ids.size, 1);
  assert.equal(ids.has(undefined as unknown as number), false);
});

test("the admin capital settings read (three seeders in parallel) works on a fresh install", async () => {
  await emptySeeds();
  const [settings, dep, wd] = await Promise.all([getCapitalSettings(), listSpeedTiers("DEPOSIT"), listSpeedTiers("WITHDRAWAL")]);
  assert.equal(settings.scope, "GLOBAL");
  assert.ok(dep.length >= 1 && wd.length >= 1);
});
