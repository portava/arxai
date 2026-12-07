-- Rollback for 2026-12-07_live_test_cycle_hold.sql. Deploy the previous code
-- FIRST (it does not read these columns), then drop them.
BEGIN;
ALTER TABLE arx_live_test_cycles DROP COLUMN IF EXISTS close_claimed_at;
ALTER TABLE arx_live_test_cycles DROP COLUMN IF EXISTS hold_seconds;
COMMIT;
