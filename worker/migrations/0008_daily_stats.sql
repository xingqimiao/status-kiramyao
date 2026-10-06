-- 0008_daily_stats.sql — the per-day pre-aggregate the strip and uptime read.
--
-- Why: the 90-day strip and the availability figure are per-day counts, but they were being
-- recomputed from the raw probe rows on every build -- `dayCounts` scanned the whole window
-- (~19,000 rows on 2026-10-02, and growing toward ~78,000 when the window fills). Historically
-- accurate rows never change, so recomputing them is pure read cost on a database that bills
-- rows read. D1's free tier is 5M rows/day.
--
-- This table holds one row per component per GMT+8 day. The cron keeps *today's* row current
-- (probes keep arriving) and never rewrites a past day: a completed day is frozen. The strip
-- then reads ~540 rows (90 days x 6 components) instead of ~19,000, and -- the point -- that
-- number no longer grows as the probe table grows.
--
-- `day_index` is the GMT+8 day index (`floor((at + 8h) / 86400000)`), exactly the expression
-- `lib/aggregate.mjs` uses, so no re-cutting is needed at read time. `total`/`ok` are the
-- same two numbers `stateFromCounts` consumes, so the aggregation rule stays in one place.
--
-- The raw probes table keeps its full window: incidents and the live per-component state still
-- need individual rows. This table only replaces the *day-grouping* scans.

CREATE TABLE IF NOT EXISTS daily_stats (
    day_index INTEGER NOT NULL,
    component TEXT    NOT NULL,
    total     INTEGER NOT NULL,
    ok        INTEGER NOT NULL,
    PRIMARY KEY (day_index, component)
);

-- The read is "the newest 90 days" (a range on day_index); the primary key already serves it
-- as a prefix, so no extra index is needed.
