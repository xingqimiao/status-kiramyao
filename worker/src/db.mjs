/**
 * Storage, on D1.
 *
 * The two history tables and every SELECT are lifted from lib/db.mjs; what changed is
 * the calling convention, and one shape decision:
 *
 *   - D1 is asynchronous (PreparedStatement.bind(...).all()/first()/run()), so the
 *     store's methods are async and the snapshot assembler awaits them once per
 *     request. That is the whole of the port for CRUD.
 *
 *   - The old `allProbes(since)` returned every row and did the grouping in JS. D1
 *     bills and CPU-charges rows *read*, and a 90-day window at a 10-minute cadence is
 *     ~13,000 rows per component, so shipping them into the Worker every request would
 *     be ~65,000 rows of deserialization inside a 10 ms (Free) CPU budget. The
 *     aggregate queries push the grouping into SQL and return a few hundred rows
 *     instead, and the two derivations that still scaled with history -- the incident
 *     runs and the newest round -- now live in the derived state (`probe_runs` /
 *     `latest_round`, migration 0009), folded from each tick's tail rather than
 *     re-scanned per build. worker/test/port.test.mjs proves the result equals the
 *     JS-side lib/snapshot.mjs over the same seeded data.
 */

export function createD1Store(db) {
  const all = async (sql, ...args) => (await db.prepare(sql).bind(...args).all()).results ?? []
  const one = async (sql, ...args) => db.prepare(sql).bind(...args).first()

  return {
    /** One probe reading. Same columns as lib/db.mjs addProbe. */
    async addProbe({ source = 'local', component, at = Date.now(), ok, statusCode = null, latencyMs = null, error = null, region = null }) {
      await db.prepare(
        'INSERT INTO probes (source, component, at, ok, status_code, latency_ms, error, region) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(source, component, at, ok ? 1 : 0, statusCode, latencyMs, error, region).run()
    },

    /**
     * One external prober round, replaced atomically.
     *
     * The prober cannot say "this is a retry", so the round is its timestamp bucket
     * (worker/src/ingest.mjs derives it). Deleting that `at` before inserting makes a
     * repeated POST a no-op rather than a second round, and D1's batch is one
     * transaction, so a half-written round cannot survive. `region` stays NULL: the
     * closed ingest schema has no field for it, and it is boce's per-node dimension.
     */
    async replaceExternalProbes(at, rows) {
      await db.batch([
        db.prepare("DELETE FROM probes WHERE source = 'external' AND at = ?").bind(at),
        ...rows.map((row) => db.prepare(
          'INSERT INTO probes (source, component, at, ok, status_code, latency_ms, error, region) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        ).bind('external', row.component, at, row.ok ? 1 : 0, row.statusCode, row.latencyMs, row.error, null)),
      ])
    },

    /**
     * The newest value per metric key, replacing the previous one.
     *
     * A metric is a *gauge*, not a log: `latestMetrics` is the only reader, and it only
     * ever wants the newest value per key (see `latestMetrics` below). The Node original
     * kept a full series because it also drew `metricSeries`; the Worker never does, so
     * every superseded row was write cost and, worse, read cost -- the table grew to
     * 40,467 rows for 13 keys, and `latestMetrics` scanned all of them on every build.
     *
     * Deleting the key's older rows in the same batch keeps the table at ~13 rows, which
     * makes the read trivial. D1's batch is one transaction, so a row can never be
     * observably missing between the delete and the insert.
     */
    async addMetric(key, value, at = Date.now()) {
      await db.batch([
        db.prepare('DELETE FROM metrics WHERE key = ?').bind(key),
        db.prepare('INSERT INTO metrics (at, key, value) VALUES (?, ?, ?)')
          .bind(at, key, value === null || value === undefined ? null : String(value)),
      ])
    },

    /** Per-component, per-GMT+8-day totals. The day cut is the same expression the page uses. */
    dayCounts(since, offsetMs) {
      return all(
        'SELECT component, CAST((at + ?) / 86400000 AS INTEGER) AS day_index, COUNT(*) AS total, SUM(ok) AS ok '
        + 'FROM probes WHERE at >= ? GROUP BY component, day_index',
        offsetMs, since,
      )
    },

    /**
     * The day strip's counts, from the pre-aggregate rather than the raw probes.
     *
     * Same row shape `dayCounts` returns, so the assembler is unchanged -- but this reads one
     * row per component per day (~540 for a full window) instead of scanning every probe in it
     * (~19,000 on 2026-10-02, and growing toward ~78,000 as the window fills). See
     * `migrations/0008_daily_stats.sql`.
     *
     * Self-healing, and that is deliberate rather than defensive habit. The pre-aggregate is
     * populated by the cron, so a database that has probes but no matching stats rows -- a
     * fresh import, a restore that predates migration 0008, or a test that seeds `probes`
     * directly -- would render its whole history grey with no error to explain why. Rather
     * than trust that the cron ran, this checks: if the stats rows do not cover every day
     * each component actually probed, it falls back to deriving the missing days from the
     * raw rows. The hot path stays a few small reads; the cold path is correct even when
     * the cron never ran.
     *
     * `sinceDayIndex` is a GMT+8 day index, which is why the caller passes `dayIndexOf(since)`
     * rather than a millisecond timestamp: the table is keyed by day, not by instant.
     */
    async dayCountsFromStats(sinceDayIndex, sinceMs, offsetMs, componentIds = []) {
      const readStats = () => all(
        'SELECT component, day_index, total, ok FROM daily_stats WHERE day_index >= ?',
        sinceDayIndex,
      )

      /**
       * The window each component actually spans, as two indexed seeks per component.
       *
       * `SELECT component, MIN(at), MAX(at) ... GROUP BY component` cannot use the
       * (component, at) index — SQLite scans every window row (measured 13,358 on
       * 2026-10-08) — and on this page's ten-minute cadence that scan alone was half the
       * day's 5.2M-row read bill. The two-subquery form seeks the index instead: 2 rows
       * per component, 12 for the whole register, measured the same day. `componentIds`
       * is the register (snapshot.mjs passes COMPONENT_IDS); omitting it falls back to
       * the grouped scan, which is fine for a test's handful of rows but must never run
       * in production.
       */
      const spans = componentIds.length > 0
        ? (await Promise.all(componentIds.map((id) => one(SPAN_SQL, id, sinceMs, id))))
          .map((row, i) => (row && row.minAt != null
            ? { component: componentIds[i], minAt: row.minAt, maxAt: row.maxAt }
            : null))
          .filter(Boolean)
        : await all(
          'SELECT component, MIN(at) AS minAt, MAX(at) AS maxAt FROM probes WHERE at >= ? GROUP BY component',
          sinceMs,
        )

      const dayOf = (at) => Math.floor((Number(at) + offsetMs) / 86400000)
      /** True when `rows` covers exactly [first probe day .. newest probe day] per component. */
      const covers = (rows) => {
        const byComponent = new Map()
        for (const row of rows) {
          const entry = byComponent.get(row.component) ?? { count: 0, min: null, max: null }
          entry.count += 1
          const idx = Number(row.day_index)
          entry.min = entry.min === null ? idx : Math.min(entry.min, idx)
          entry.max = entry.max === null ? idx : Math.max(entry.max, idx)
          byComponent.set(row.component, entry)
        }
        return spans.length > 0 && spans.every((span) => {
          const have = byComponent.get(span.component)
          if (!have) return false
          const first = dayOf(span.minAt)
          const last = dayOf(span.maxAt)
          return have.min === first && have.max === last && have.count === last - first + 1
        })
      }

      const stats = await readStats()
      if (covers(stats)) return stats

      // Incomplete. Persist the missing days with the nightly's own backfill rather than
      // only merging them in memory: the previous fallback recomputed the whole window and
      // stored nothing, so one missing day cost the raw scan on every ten-minute build
      // (134 builds x 26,793 rows on 2026-10-08) until the nightly happened to catch up.
      // Healing here means the fast path resumes on the very next build, whatever the
      // nightly does — and it is why a hole can no longer tax the whole day's budget.
      await backfill(db, sinceDayIndex, offsetMs)
      const healed = await readStats()
      if (covers(healed)) return healed

      // Still short — the probes for a missing day are gone (pruned), so nothing can fill
      // it. Merge the raw per-day counts, letting the pre-aggregate win where it has a row.
      const raw = await all(
        'SELECT component, CAST((at + ?) / 86400000 AS INTEGER) AS day_index, COUNT(*) AS total, SUM(ok) AS ok '
        + 'FROM probes WHERE at >= ? GROUP BY component, day_index',
        offsetMs, sinceMs,
      )
      const have = new Set(healed.map((r) => `${r.day_index}:${r.component}`))
      return [...healed, ...raw.filter((r) => !have.has(`${r.day_index}:${r.component}`))]
    },

    /**
     * Recompute and upsert the daily_stats row for one GMT+8 day index.
     *
     * Called every build for *today* only. A past day is never rewritten: once a day is over
     * its probes cannot change, so its row is frozen the first time it is written and every
     * later build reads it instead of re-deriving it. That is the whole saving -- the cost of
     * the strip stops scaling with the probe table.
     *
     * The scan is bounded to the one day (`at >= dayStart AND at < dayEnd`), which is ~144
     * rows at the ten-minute cadence rather than the window's thousands.
     *
     * `INSERT OR REPLACE` so a re-run inside the same day is idempotent. Rows for days that
     * produced no probes at all are simply absent, and the assembler already renders an absent
     * day as `grey`.
     */
    async refreshDailyStats(dayIndex, dayStartMs, dayEndMs) {
      // The day index is stated, not derived: every row in [dayStartMs, dayEndMs) IS that
      // GMT+8 day by construction of the caller's bounds. (Computing it with `at + ?`
      // here once read `?` as the day index instead of the 8h offset and cut the days at
      // UTC — the pre-aggregate then disagreed with the raw aggregate until the fallback
      // masked it.)
      await db.prepare(
        'INSERT OR REPLACE INTO daily_stats (day_index, component, total, ok) '
        + 'SELECT ?, component, COUNT(*) AS total, SUM(ok) AS ok '
        + 'FROM probes WHERE at >= ? AND at < ? GROUP BY component',
      ).bind(dayIndex, dayStartMs, dayEndMs).run()
    },

    /**
     * Fill daily_stats for every completed day that is missing from it.
     *
     * Without this, history predating the table renders grey until each day happens to be
     * refreshed -- and a past day never is, so it would stay grey forever. One full-window
     * aggregate, but only for days not already present (`LEFT JOIN ... IS NULL`), so a re-run
     * costs a scan and writes nothing. The steady state is that only today's row moves.
     *
     * Bounded to `sinceDayIndex` so a 90-day window is not limited by a stale earlier import.
     */
    async backfillDailyStats(sinceDayIndex, offsetMs) {
      await backfill(db, sinceDayIndex, offsetMs)
    },

    /**
     * The newest round per component: what currentState judges.
     *
     * An indexed seek per component (`at = (SELECT MAX(at) ... WHERE component = ?)`)
     * rather than a ROW_NUMBER() window over every probe row. D1's window functions
     * re-materialise the table several times, which measured 30,003 rows read on a
     * 7,908-row table; this form measured 15,902. Same rows, half the bill.
     */
    newestRounds(since) {
      return all(
        'SELECT p.component, p.at, '
        + '  (SELECT COUNT(*) FROM probes WHERE component = p.component AND at = p.at) AS total, '
        + '  (SELECT SUM(ok) FROM probes WHERE component = p.component AND at = p.at) AS ok '
        + 'FROM probes p '
        + 'WHERE p.at = (SELECT MAX(at) FROM probes WHERE component = p.component AND at >= ?) '
        + 'GROUP BY p.component',
        since,
      )
    },

    /**
     * Probe runs, collapsed in SQL — the raw-table oracle for the derived state.
     *
     * Production no longer calls this per build (`maintainDerivedState` +
     * `runSegments` replaced that); it stays as the independent formulation the tests
     * hold next to the incremental fold, and its CTE is what `rebuildDerivedState`
     * re-derives from. A healthy 90-day window is one row per component instead of
     * 13,000. `last_error` is the error of the run's final probe — the only error
     * `incidentsFromRuns` reads.
     */
    runs(since) {
      return all(
        'SELECT component, ok, from_at, last_at, n, '
        + '  (SELECT p2.error FROM probes p2 WHERE p2.component = g.component AND p2.at = g.last_at) AS last_error '
        + 'FROM ('
        + '  WITH ordered AS ('
        + '    SELECT component, at, ok, LAG(ok) OVER (PARTITION BY component ORDER BY at) AS prev '
        + '    FROM probes WHERE at >= ?'
        + '  ), marked AS ('
        + '    SELECT component, at, ok, SUM(CASE WHEN prev IS NULL OR prev <> ok THEN 1 ELSE 0 END) '
        + '           OVER (PARTITION BY component ORDER BY at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS grp '
        + '    FROM ordered'
        + '  ) '
        + '  SELECT component, ok, MIN(at) AS from_at, MAX(at) AS last_at, COUNT(*) AS n '
        + '  FROM marked GROUP BY component, grp, ok'
        + ') g '
        + 'ORDER BY g.component, g.from_at',
        since,
      )
    },

    // --- derived state (migrations/0009_derived_state.sql) --------------------
    //
    // The runs collapse and the newest round were the two most expensive queries in the
    // build (75,886 + 19,044 rows against a 9,484-row table, 2026-10-02). Both are
    // maintainable from the tail: a closed run can never change, and the newest round is
    // one row per component. The cron folds each tick's new probes into `probe_runs` /
    // `latest_round`; the build reads those instead of re-scanning the window. That is
    // what lets the rebuild run every ten minutes instead of every sixty.

    /**
     * Fold every probe that arrived since the last maintenance into the derived state.
     *
     * Per component: read the last run, read the raw probes after it (a bounded, indexed
     * tail — one round's worth on a steady tick), collapse the tail into runs in JS with
     * the same rule the SQL collapse uses (a new run on an ok transition; no gap logic —
     * the SQL grouping has none either), then extend the last run or append the new ones.
     * `latest_round` is refreshed from the same tail, or refilled when the row went
     * missing (a restore predating the table). The prune at the end drops runs that aged
     * out of the incident window; the one open run straddling the window keeps its true
     * start and full count, which is the documented ceiling against the raw SQL's clip.
     *
     * Idempotent, and safe under two concurrent callers: the extension is a compare-and-
     * set on the picked row's rowid — a loser's UPDATE matches zero rows — and the
     * inserts are OR IGNORE against the whole-row unique index (migration 0010), so a
     * raced double-merge cannot double-count a round. Same-instant probes with mixed
     * verdicts (a CN round: 28 nodes, some failing) legitimately produce several runs
     * starting at the same `at`; row identity is the whole row, so they coexist.
     *
     * Ceiling, ponytail: a round re-ingested at the same `at` with a different outcome is
     * invisible to the tail (it starts past `last_at`), so the derived state stays stale
     * until `rebuildDerivedState` runs. The nightly gate is the drift net for that.
     */
    async maintainDerivedState(components, floorMs) {
      for (const component of components) {
        const last = await one(
          'SELECT rowid AS rid, ok, from_at, last_at, n FROM probe_runs '
          + 'WHERE component = ? ORDER BY from_at DESC, last_at DESC, ok DESC LIMIT 1',
          component,
        )
        const cutoff = last ? Number(last.last_at) + 1 : floorMs
        const tailRows = await all(
          'SELECT at, ok, error FROM probes WHERE component = ? AND at >= ? ORDER BY at',
          component, cutoff,
        )
        const tail = collapseRuns(tailRows)
        let newestRound = null

        if (tail.length > 0) {
          const ops = []
          const [first, ...rest] = tail
          if (last && Number(last.ok) === first.ok) {
            ops.push(db.prepare(
              'UPDATE probe_runs SET last_at = ?, n = n + ?, last_error = ? WHERE rowid = ?',
            ).bind(
              first.lastAt, first.n, first.ok ? '' : (first.lastError ?? ''),
              Number(last.rid),
            ))
          } else {
            rest.unshift(first)
          }
          ops.push(...rest.map((r) => db.prepare(
            'INSERT OR IGNORE INTO probe_runs (component, ok, from_at, last_at, n, last_error) '
            + 'VALUES (?, ?, ?, ?, ?, ?)',
          ).bind(component, r.ok, r.from, r.lastAt, r.n, r.ok ? '' : (r.lastError ?? ''))))
          await db.batch(ops)

          // The tail's rows at the newest instant ARE the newest round, so total/ok come
          // free from the raw read — no seek needed.
          const maxAt = tailRows[tailRows.length - 1].at
          const roundRows = tailRows.filter((row) => row.at === maxAt)
          newestRound = {
            at: Number(maxAt),
            total: roundRows.length,
            ok: roundRows.reduce((sum, row) => sum + Number(row.ok), 0),
          }
        } else {
          // No new probes. Steady state costs one read: the row is already there. A
          // missing row (post-migration, pre-first-probe for this component) is refilled
          // from two indexed seeks; drift in an existing row is the nightly's problem.
          const existing = await one('SELECT component FROM latest_round WHERE component = ?', component)
          if (!existing) {
            const max = await one('SELECT MAX(at) AS at FROM probes WHERE component = ?', component)
            if (max?.at !== null && max?.at !== undefined) {
              const agg = await one(
                'SELECT COUNT(*) AS total, COALESCE(SUM(ok), 0) AS ok FROM probes WHERE component = ? AND at = ?',
                component, max.at,
              )
              newestRound = { at: Number(max.at), total: Number(agg.total), ok: Number(agg.ok) }
            }
          }
        }

        if (newestRound) {
          await db.prepare(
            'INSERT OR REPLACE INTO latest_round (component, at, total, ok) VALUES (?, ?, ?, ?)',
          ).bind(component, newestRound.at, newestRound.total, newestRound.ok).run()
        }
      }

      // Runs that aged out of the incident window. The table is a handful of rows, so a
      // scan here is free.
      await db.prepare('DELETE FROM probe_runs WHERE last_at < ?').bind(floorMs).run()
    },

    /**
     * Re-derive the whole derived state from the raw probes, in three statements.
     *
     * The drift net the incremental maintenance leans on: a replaced round, a restored
     * database, an import, or any bug in the fold — all of it is corrected here, on the
     * nightly gate. One window-function collapse over the incident window (the expensive
     * query, once a day), then the failed runs pick up their last error from one indexed
     * seek each — failed runs are rare, so this is a handful of seeks.
     */
    async rebuildDerivedState(floorMs) {
      await db.batch([
        db.prepare('DELETE FROM probe_runs'),
        db.prepare(
          'INSERT INTO probe_runs (component, ok, from_at, last_at, n, last_error) '
          + 'WITH ordered AS ('
          + '  SELECT component, at, ok, LAG(ok) OVER (PARTITION BY component ORDER BY at) AS prev '
          + '  FROM probes WHERE at >= ?'
          + '), marked AS ('
          + '  SELECT component, at, ok, SUM(CASE WHEN prev IS NULL OR prev <> ok THEN 1 ELSE 0 END) '
          + '         OVER (PARTITION BY component ORDER BY at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS grp '
          + '  FROM ordered'
          + ') '
          // DISTINCT: same-instant mixed-verdict probes (a CN round) can yield two groups
          // with identical ranges and counts; the whole-row unique index admits one.
          + 'SELECT DISTINCT component, ok, MIN(at) AS from_at, MAX(at) AS last_at, COUNT(*) AS n, \'\' '
          + 'FROM marked GROUP BY component, grp, ok',
        ).bind(floorMs),
        db.prepare(
          'UPDATE probe_runs SET last_error = COALESCE(('
          + '  SELECT p.error FROM probes p WHERE p.component = probe_runs.component AND p.at = probe_runs.last_at'
          + '), \'\') WHERE ok = 0',
        ),
      ])
    },

    /**
     * The derived runs, in the same shape (and order) `runs()` returns. `last_error` is
     * stored NOT NULL ('' for none) so the row-unique index can compare it; the empty
     * string is mapped back to null here.
     */
    runSegments() {
      return all(
        'SELECT component, ok, from_at, last_at, n, '
        + 'CASE WHEN last_error = \'\' THEN NULL ELSE last_error END AS last_error '
        + 'FROM probe_runs ORDER BY component, from_at',
      )
    },

    /** The newest round per component, in the same shape `newestRounds()` returns. */
    latestRounds(since) {
      return since === undefined
        ? all('SELECT component, at, total, ok FROM latest_round')
        : all('SELECT component, at, total, ok FROM latest_round WHERE at >= ?', since)
    },

    /** The newest reading for one component, for the health check. */
    latestProbe(component) {
      return one(
        'SELECT at, ok, status_code AS statusCode, latency_ms AS latencyMs, error '
        + 'FROM probes WHERE component = ? ORDER BY at DESC LIMIT 1',
        component,
      )
    },

    /**
     * The newest value per key. `addMetric` keeps only one row per key, so this is a
     * tiny read; the self-join is kept (rather than a plain `SELECT *`) only so that a
     * table that still holds older history -- e.g. between a deploy and the next cron
     * collapse -- cannot return a superseded value.
     */
    async latestMetrics() {
      const rows = await all(
        'SELECT m.key AS key, m.value AS value, m.at AS at FROM metrics m '
        + 'JOIN (SELECT key, MAX(at) AS at FROM metrics GROUP BY key) x '
        + 'ON x.key = m.key AND x.at = m.at',
      )
      const map = new Map()
      for (const row of rows) map.set(row.key, { value: row.value, at: row.at })
      return map
    },

    // --- the rendered snapshot (cached; see migrations/0006_snapshot_cache.sql) ---

    /**
     * The stored snapshot, or null when none has been built yet.
     *
     * One row read, which is the whole point: a page view must not re-run the build.
     */
    async readSnapshot() {
      const row = await one('SELECT built_at AS builtAt, value FROM snapshot WHERE id = 1')
      if (!row) return null
      try {
        return { builtAt: Number(row.builtAt), value: JSON.parse(row.value) }
      } catch {
        // A corrupt row must not pin the page to a 500 for as long as it sits there.
        // Treat it as absent; the caller rebuilds and overwrites.
        return null
      }
    },

    /**
     * Write the snapshot, preserving `raw_built_at` unless the caller names one.
     *
     * The nightly rebuild stamps the raw pass through `markRawRebuilt`; every ordinary
     * rebuild between nightlies must not wipe that stamp, which is why this is an upsert
     * with a COALESCE rather than a plain replace of the row.
     */
    async writeSnapshot(builtAt, value) {
      await db.prepare(
        'INSERT INTO snapshot (id, built_at, value, raw_built_at) VALUES (1, ?, ?, NULL) '
        + 'ON CONFLICT(id) DO UPDATE SET built_at = excluded.built_at, value = excluded.value',
      ).bind(builtAt, JSON.stringify(value)).run()
    },

    /** The nightly's stamp: the last time the derived state was re-derived from raw. */
    async markRawRebuilt(at) {
      await db.prepare(
        'INSERT INTO snapshot (id, built_at, value, raw_built_at) VALUES (1, ?, ?, ?) '
        + 'ON CONFLICT(id) DO UPDATE SET raw_built_at = excluded.raw_built_at',
      ).bind(at, '', at).run()
    },

    /** Both snapshot timestamps, without parsing the (large) value. */
    async snapshotStamps() {
      const row = await one('SELECT built_at AS builtAt, raw_built_at AS rawBuiltAt FROM snapshot WHERE id = 1')
      return {
        builtAt: row ? Number(row.builtAt) : null,
        rawBuiltAt: row?.rawBuiltAt != null ? Number(row.rawBuiltAt) : null,
      }
    },

    // --- manual declarations (the Access-gated /admin) ------------------------

    async listEvents(limit = 50) {
      const rows = await all(
        'SELECT id, severity, reason, component, started_at, created_at, created_by, resolved_at, resolved_by '
        + 'FROM events ORDER BY created_at DESC, id DESC LIMIT ?',
        limit,
      )
      return rows.map(fromEventRow)
    },

    /** Returns the new row. INSERT ... RETURNING id is one statement, so no last_rowid race. */
    async createEvent({ severity, reason, component = null, startedAt, createdAt, createdBy }) {
      const row = await one(
        'INSERT INTO events (severity, reason, component, started_at, created_at, created_by) '
        + 'VALUES (?, ?, ?, ?, ?, ?) RETURNING id, severity, reason, component, started_at, created_at, created_by, resolved_at, resolved_by',
        severity, reason, component, startedAt, createdAt, createdBy,
      )
      return fromEventRow(row)
    },

    /**
     * "Declare recovered": sets resolved_at exactly once. Returns the row, or null if
     * it was already resolved (so a double submit is a no-op rather than a rewrite of
     * the audit trail).
     */
    async resolveEvent(id, { resolvedAt, resolvedBy }) {
      const row = await one(
        'UPDATE events SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL '
        + 'RETURNING id, severity, reason, component, started_at, created_at, created_by, resolved_at, resolved_by',
        resolvedAt, resolvedBy, id,
      )
      return row ? fromEventRow(row) : null
    },

    /** Drop history outside the window, exactly as lib/db.mjs prune. */
    async prune(cutoff) {
      await db.batch([
        db.prepare('DELETE FROM probes WHERE at < ?').bind(cutoff),
        db.prepare('DELETE FROM metrics WHERE at < ?').bind(cutoff),
      ])
    },

    /**
     * Collapse the metrics table to one row per key.
     *
     * `addMetric` now replaces each key's row, so the table stops growing -- but that
     * only applies going forward. A table that predates the change still holds every
     * historical row (40,467 for 13 keys at the time of writing), and each one of those
     * inflates `latestMetrics` until the key happens to be rewritten. This runs from the
     * cron so the collapse happens on the next tick rather than waiting on whichever
     * metric is written last, which may be the daily one.
     *
     * Idempotent: once collapsed, the delete matches the rows it keeps and does nothing.
     */
    async collapseMetrics() {
      await db.prepare(
        'DELETE FROM metrics WHERE at < (SELECT MAX(at) FROM metrics m2 WHERE m2.key = metrics.key)',
      ).run()
    },
  }
}

/**
 * The two indexed seeks that describe one component's probe window.
 *
 * `MAX(at)`/`MIN(at)` inside a correlated subquery let SQLite walk the `(component, at)`
 * index to the first/last entry instead of scanning the component's rows; `GROUP BY
 * component` around the same aggregates does not, and reads every window row. This is the
 * whole reason the completeness check is affordable.
 */
const SPAN_SQL = 'SELECT (SELECT MIN(at) FROM probes WHERE component = ? AND at >= ?) AS minAt, '
  + '(SELECT MAX(at) FROM probes WHERE component = ?) AS maxAt'

/**
 * Fill `daily_stats` for every completed day that is missing from it (migration 0008).
 *
 * Shared by the nightly `backfillDailyStats` method and the self-heal inside
 * `dayCountsFromStats`, so the two cannot drift. One full-window aggregate, but only for
 * days not already present (`LEFT JOIN ... IS NULL`), so a re-run writes nothing.
 *
 * The GROUP BY repeats the day expression instead of naming the `day_index` alias: with
 * `daily_stats d` in scope, a bare `day_index` resolves to `d.day_index` — NULL for every
 * unmatched row — so every missing day collapsed into one NULL bucket. That was invisible
 * while only one day was ever missing (the nightly caught up a single hole), but it would
 * mis-count the moment two were, which is exactly what the in-build heal must handle.
 */
async function backfill(db, sinceDayIndex, offsetMs) {
  await db.prepare(
    'INSERT OR IGNORE INTO daily_stats (day_index, component, total, ok) '
    + 'SELECT CAST((p.at + ?) / 86400000 AS INTEGER) AS day_index, p.component, COUNT(*) AS total, SUM(p.ok) AS ok '
    + 'FROM probes p '
    + 'LEFT JOIN daily_stats d '
    + '  ON d.day_index = CAST((p.at + ?) / 86400000 AS INTEGER) AND d.component = p.component '
    + 'WHERE p.at >= ? AND d.day_index IS NULL '
    + 'GROUP BY CAST((p.at + ?) / 86400000 AS INTEGER), p.component',
  ).bind(offsetMs, offsetMs, sinceDayIndex, offsetMs).run()
}

/**
 * Collapse time-ordered probe rows into runs of the same state, in JS.
 *
 * The same rule the SQL collapse in `runs()`/`rebuildDerivedState` applies: a new run
 * starts on an ok transition, and nothing else — deliberately no gap logic, because the
 * SQL grouping has none either and the two must agree (the port test holds them side by
 * side). Used only on the maintenance tail, which is one round's worth of rows on a
 * steady tick; the wholesale derivation stays in SQL.
 */
function collapseRuns(rows) {
  const runs = []
  for (const row of rows) {
    const ok = Number(row.ok)
    const at = Number(row.at)
    const last = runs[runs.length - 1]
    if (last && last.ok === ok) {
      last.lastAt = at
      last.n += 1
      if (!ok) last.lastError = row.error ?? null
    } else {
      runs.push({ ok, from: at, lastAt: at, n: 1, lastError: ok ? null : (row.error ?? null) })
    }
  }
  return runs
}

function fromEventRow(row) {
  if (!row) return null
  return {
    id: row.id,
    severity: row.severity,
    reason: row.reason,
    /**
     * Null when the declaration predates the column, [] when the operator chose
     * nothing. Kept as the raw string here and split at the edge that has the
     * component register (`lib/components.mjs`), so this module stays a row mapper.
     */
    component: row.component ?? null,
    startedAt: row.started_at,
    createdAt: row.created_at,
    createdBy: row.created_by,
    resolvedAt: row.resolved_at ?? null,
    resolvedBy: row.resolved_by ?? null,
  }
}
