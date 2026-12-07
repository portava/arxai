// Live Test Cycle background advancer.
//
// WHY THIS EXISTS: `advanceCycle` used to run only when the owner's page
// polled it. With a forward-test hold (holdSeconds) the auto-close is due
// minutes after the open, and a closed browser tab must not leave the
// position open past its hold. This worker advances every open cycle on a
// fixed cadence so the close is queued when the hold ends, page or no page.
//
// SAFETY:
//   * ORIGINATES nothing. It only calls `advanceCycle` for cycles the owner
//     already started; every close still goes through the standard
//     draft → confirm → dispatch path with every gate.
//   * A UI poll and this worker can run `advanceCycle` at the same moment:
//     the close is behind a one-winner compare-and-set claim, and every
//     state write is compare-and-set on the status it read.
//   * Non-overlapping, fail-soft, unref'd timer.
//   * Opt-out only: set ARX_LIVE_TEST_CYCLE_WORKER_ENABLED to a false-y value
//     to disable (logged loudly; held cycles then close only while the page
//     is open).

import { inArray } from "drizzle-orm";
import { db, arxLiveTestCyclesTable } from "@workspace/db";
import { advanceCycle } from "./liveTestCycle.js";
import { logger } from "../logger.js";

export const LIVE_TEST_CYCLE_WORKER_INTERVAL_MS = 15 * 1000;

/** Non-terminal states the worker advances (PENDING_PRECHECK is owned by
 *  the in-flight /start request). */
const ADVANCEABLE = ["OPEN_DISPATCHED", "OPEN_FILLED", "CLOSE_DISPATCHED"];

const DISABLE_VALUES = new Set(["0", "false", "off", "no"]);

/** PURE — is the worker enabled? Absent env = ENABLED. */
export function liveTestCycleWorkerEnabled(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  return !DISABLE_VALUES.has(raw.trim().toLowerCase());
}

/** One pass: advance every open cycle. Errors on one cycle never stop the rest. */
export async function runLiveTestCycleSweepOnce(): Promise<{ checked: number; errors: number }> {
  const open = await db.select({ cycleId: arxLiveTestCyclesTable.cycleId, userId: arxLiveTestCyclesTable.userId })
    .from(arxLiveTestCyclesTable)
    .where(inArray(arxLiveTestCyclesTable.status, ADVANCEABLE));
  let errors = 0;
  for (const c of open) {
    try {
      await advanceCycle({ userId: c.userId, cycleId: c.cycleId });
    } catch (err) {
      errors++;
      logger.warn({ err, cycleId: c.cycleId }, "live_test_cycle_advance_failed");
    }
  }
  return { checked: open.length, errors };
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export function startLiveTestCycleWorker(): void {
  if (timer) return;
  if (!liveTestCycleWorkerEnabled(process.env["ARX_LIVE_TEST_CYCLE_WORKER_ENABLED"])) {
    logger.warn(
      { flag: "ARX_LIVE_TEST_CYCLE_WORKER_ENABLED" },
      "live_test_cycle_worker_DISABLED_by_env — a held live test cycle closes only while its page is open",
    );
    return;
  }
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runLiveTestCycleSweepOnce()
      .then((r) => { if (r.errors > 0) logger.warn(r, "live_test_cycle_sweep_errors"); })
      .catch((err) => logger.warn({ err }, "live_test_cycle_sweep_failed"))
      .finally(() => { running = false; });
  }, LIVE_TEST_CYCLE_WORKER_INTERVAL_MS).unref();
  logger.info({ intervalMs: LIVE_TEST_CYCLE_WORKER_INTERVAL_MS }, "live_test_cycle_worker_started");
}

export function stopLiveTestCycleWorker(): void {
  if (timer) { clearInterval(timer); timer = null; }
}
