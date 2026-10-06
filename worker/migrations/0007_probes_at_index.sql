-- 0007_probes_at_index.sql — an index on `at` alone, for the prune.
--
-- `prune()` deletes by age (`DELETE FROM probes WHERE at < ?`) and runs every cron tick --
-- 144 times a day. The only indexes on `probes` are `(component, at)` and `(source, at)`,
-- neither of which can serve a predicate on `at` alone: SQLite cannot use a composite index
-- when the leading column is unconstrained, so the delete fell back to `SCAN probes` —
-- measured 2026-10-02, 9,484 rows per prune, ~1.4M rows read a day just to delete nothing
-- (the 90-day window is not full yet). D1 bills rows read, so that scan was pure cost.
--
-- This index is narrow (one column) and is what makes the age predicate seek rather than
-- scan. The retention window still removes the same rows; it just stops paying for the ones
-- it keeps.

CREATE INDEX IF NOT EXISTS idx_probes_at ON probes(at);
