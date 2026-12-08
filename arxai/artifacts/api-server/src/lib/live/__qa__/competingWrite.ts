// Test helper: a real write race on Postgres. A second connection makes a
// competing UPDATE inside an open transaction, so it holds the row lock. The
// code under test then reads the old committed row and issues its own UPDATE,
// which blocks on that lock. When the competing transaction commits, Postgres
// re-checks the blocked UPDATE's WHERE against the new row version: a
// compare-and-set on the status it read finds no row, and an id-only WHERE
// overwrites the competing write. No timing assumption beyond "the code under
// test has reached its UPDATE within `holdMs`".
import assert from "node:assert/strict";
import { pool } from "@workspace/db";

export async function withCompetingWrite<T>(
  competingSql: string,
  params: unknown[],
  underTest: () => Promise<T>,
  holdMs = 500,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query(competingSql, params);
    assert.equal(r.rowCount, 1, "the competing write must hit exactly one row");
    const pending = underTest();
    // Surface an early rejection instead of an unhandled one while we wait.
    pending.catch(() => undefined);
    await new Promise((res) => setTimeout(res, holdMs));
    await client.query("COMMIT");
    return await pending;
  } finally {
    // An uncommitted competing write (the code under test threw first) is
    // rolled back before the connection goes back to the pool.
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}
