-- 0009_derived_state.sql — the incrementally maintained state the snapshot reads.
--
-- Why: the snapshot build re-derived the incident runs and the newest round from the raw
-- probe table on every rebuild. `runs()` (the window-function collapse) was the single
-- most expensive query in the build — 75,886 rows read against a 9,484-row table on
-- 2026-10-02 — and `newestRounds` added ~19,000 more. That cost is what forced the
-- rebuild to be throttled to once an hour (SNAPSHOT_REBUILD_MINUTES), which is why the
-- page lagged an hour behind the probes.
--
-- Both derivations are maintainable from the tail: a *closed* run can never change (new
-- probes only extend or close each component's last run), and the newest round is one row
-- per component. So the cron maintains these tables from the probes that arrived since
-- the last tick and the build reads them instead of re-scanning the window — the same
-- move `daily_stats` (0008) made for the day strip. `rebuildDerivedState` re-derives both
-- from the raw table wholesale, on a nightly gate, as the drift net for anything the
-- incremental path cannot see (a replaced round, a restored database, an import).
--
--   probe_runs   one row per maximal same-ok sequence per component, within the incident
--                window (INCIDENT_LOOKBACK_DAYS). `last_error` is the error of the run's
--                final probe — the only error `incidentsFromRuns` reads, which is what
--                lets the build drop the per-failure `failedProbes` scan entirely.
--   latest_round one row per component: the newest round's instant and its total/ok.
--
-- Rows are NOT seeded here. The first maintenance derives them from the raw probes (one
-- bounded read per component), so a fresh deploy is correct on its first cron tick and
-- the migration stays schema-only.

CREATE TABLE IF NOT EXISTS probe_runs (
    component  TEXT    NOT NULL,
    ok         INTEGER NOT NULL,
    from_at    INTEGER NOT NULL,
    last_at    INTEGER NOT NULL,
    n          INTEGER NOT NULL,
    last_error TEXT,
    PRIMARY KEY (component, from_at)
);

CREATE TABLE IF NOT EXISTS latest_round (
    component TEXT PRIMARY KEY,
    at        INTEGER NOT NULL,
    total     INTEGER NOT NULL,
    ok        INTEGER NOT NULL
);

-- The nightly raw rebuild's timestamp, so the cron can gate on it. NULL until the first
-- nightly pass; the snapshot row itself is 0006's one-row cache.
ALTER TABLE snapshot ADD COLUMN raw_built_at INTEGER;
