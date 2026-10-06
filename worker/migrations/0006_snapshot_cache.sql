-- 0006_snapshot_cache.sql — the rendered snapshot, built once per cron instead of per view.
--
-- Why this exists: D1 bills rows *read*, and the page's snapshot runs six aggregate
-- queries on every request. `runs()` (the window-function collapse behind the incident
-- list) scans the probe table eight times -- 63k rows on a 7.9k-row table -- and
-- `dayCounts` adds 16k, so each build reads ~84k rows. With a 60 s page cache and real
-- traffic that measured 4.8M rows read a day against a 5M limit: the page was one busy
-- day from being throttled by its own read amplification.
--
-- The cron already runs every ten minutes to write the metrics. It now also builds the
-- snapshot once and stores it here; a page view reads one row. Manual declarations are
-- NOT part of the stored snapshot -- they are overlaid fresh on every request (see
-- worker/src/snapshot.mjs), so an operator declaring an incident still sees it on the
-- public page immediately rather than at the next tick.
--
-- One row, pinned by `id = 1`. The value is the assembled snapshot JSON minus the
-- request-time fields; `built_at` is what the page reports as its build time and what a
-- future staleness guard would read.

CREATE TABLE IF NOT EXISTS snapshot (
    id       INTEGER PRIMARY KEY CHECK (id = 1),
    built_at INTEGER NOT NULL,
    value    TEXT    NOT NULL
);
