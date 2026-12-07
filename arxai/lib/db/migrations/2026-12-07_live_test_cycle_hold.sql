-- Live Test Cycle forward-test hold + close claim.
-- hold_seconds: the auto-close waits until the open has been filled this long
-- (0 = close on fill, the previous behaviour, so every existing row keeps it).
-- close_claimed_at: one compare-and-set before the close is drafted, so a UI
-- poll and the background worker never both queue a close.
-- Additive only: no row is changed or removed. Not applied by this change:
-- owner runbook. Order: apply BEFORE deploying the code (the new code reads
-- both columns; the old code ignores them).

BEGIN;
ALTER TABLE arx_live_test_cycles ADD COLUMN IF NOT EXISTS hold_seconds integer NOT NULL DEFAULT 0;
ALTER TABLE arx_live_test_cycles ADD COLUMN IF NOT EXISTS close_claimed_at timestamptz;
COMMIT;
