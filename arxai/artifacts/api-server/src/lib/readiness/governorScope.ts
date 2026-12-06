// Whose readiness evaluation a stored row is.
//
// risk_governor_evaluations / risk_governor_events have no owner column, but an
// evaluation is computed for one trader (routes pass the caller as `userId`) and
// its metrics, hard blocks and soft warnings describe that trader's paper P&L
// and limits. The owner is carried in the governor id instead of a new column:
//   gov_u<userId>_<uuid>  — one trader's evaluation
//   gov_<uuid>            — install-wide (operator) evaluation, or a row
//                           written before this tag existed.
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

const OWNED = /^gov_u(-?\d+)_/;

export function governorIdFor(scopeUserId: number | null): string {
  return scopeUserId == null ? `gov_${randomUUID()}` : `gov_u${scopeUserId}_${randomUUID()}`;
}

/** The trader a governor id belongs to; null for install-wide/legacy ids. */
export function governorOwner(governorId: string): number | null {
  const m = OWNED.exec(governorId);
  return m ? Number(m[1]) : null;
}

/**
 * Rows a caller may read: an operator (scope null) reads every row; a trader
 * reads only rows tagged with their own id. LIKE wildcards are escaped.
 */
export function governorScopeWhere(column: PgColumn, scopeUserId: number | null): SQL | undefined {
  if (scopeUserId == null) return undefined;
  return sql`${column} LIKE ${`gov\\_u${Math.trunc(scopeUserId)}\\_%`}`;
}
