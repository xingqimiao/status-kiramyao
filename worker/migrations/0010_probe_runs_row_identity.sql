-- 0010_probe_runs_row_identity.sql — let probe_runs store what the collapse actually produces.
--
-- 0009 gave probe_runs PRIMARY KEY (component, from_at), assuming a component's probes at
-- one instant share one verdict. They do not: site_cn's daily sample is 28 mainland nodes
-- reported at one `at`, and a round with 24 ok / 4 failing splits into several same-ok runs
-- that all start at that same `at` — the raw SQL collapse (and lib's toRuns over ties) has
-- always produced them, so the first nightly rebuild on real data died with
-- SQLITE_CONSTRAINT_PRIMARYKEY and the cron never rebuilt.
--
-- The table's job is to hold exactly what the collapse yields, deduplicated — so identity
-- is the whole row, not (component, from_at). `last_error` becomes NOT NULL DEFAULT ''
-- because NULL is never equal to NULL in a UNIQUE index; runSegments maps '' back to NULL
-- so the assembler keeps the shape incidentsFromRuns expects.
--
-- Regenerating the table is free: every row in it is derived, and the next maintenance or
-- nightly rebuild refills it (in production the very next cron tick).

DROP TABLE probe_runs;

CREATE TABLE probe_runs (
    component  TEXT    NOT NULL,
    ok         INTEGER NOT NULL,
    from_at    INTEGER NOT NULL,
    last_at    INTEGER NOT NULL,
    n          INTEGER NOT NULL,
    last_error TEXT    NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX idx_probe_runs_row      ON probe_runs (component, ok, from_at, last_at, n, last_error);
CREATE INDEX        idx_probe_runs_component ON probe_runs (component, from_at);
