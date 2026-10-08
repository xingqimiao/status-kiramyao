/**
 * The snapshot, assembled from D1 aggregates.
 *
 * lib/snapshot.mjs is still the Node service's assembler and is unchanged. This is the
 * Worker's, and it exists only because the storage read is a different shape: it takes
 * day counts, the newest round, collapsed runs and the metrics instead of raw probe
 * arrays. Every *rule* is imported, not re-implemented -- mergeDay/stateFromCounts/
 * overallState from lib/aggregate.mjs, incidentsFromRuns from lib/incidents.mjs, the
 * component register from lib/components.mjs -- and worker/test/port.test.mjs feeds the
 * same seeded database through both assemblers and asserts they agree field for field.
 */
import {
  DEFAULT_TOLERATED_FAILURE_RATIO, measuredWindowDays, mergeDay, overallState, stateFromCounts,
  STATUS_UTC_OFFSET_MS, statusDayIndex,
} from '../../lib/aggregate.mjs'
import { incidentsFromRuns } from '../../lib/incidents.mjs'
import { COMPONENTS, parseComponents } from '../../lib/components.mjs'
import { overlayManual } from './manual.mjs'

export { COMPONENTS }

/** The register's ids, for the derived-state maintenance (which folds probes per component). */
const COMPONENT_IDS = COMPONENTS.map((c) => c.id)

const DAY_MS = 24 * 60 * 60 * 1000

/** The component whose freshness the health check reports on. Same choice as lib/snapshot.mjs. */
export const HEALTH_COMPONENT = 'site_overseas'

const STALE_AFTER_ROUNDS = 3
const GAP_ROUNDS = 3
const FLAP_ROUNDS = 4

const dayIndexOf = (atMs) => Math.floor((atMs + STATUS_UTC_OFFSET_MS) / DAY_MS)
const dayKeyOfIndex = (i) => new Date(i * DAY_MS).toISOString().slice(0, 10)

/** The same per-component tolerated failure rate lib/snapshot.mjs derives. */
function toleratedFor(component, config) {
  const base = DEFAULT_TOLERATED_FAILURE_RATIO[component.source] ?? 0
  if (component.source !== 'boce') return base
  const override = Number(config.cnToleratedFailureRatio)
  return Number.isFinite(override) && override >= 0 && override <= 1 ? override : base
}

/** Rounds per component: a daily row and a 10-minute row do not go stale on the same clock. */
const cadenceFor = (component, config) => (component.source === 'boce'
  ? config.boce.intervalHours * 60
  : config.probeIntervalMinutes)

/**
 * How far back the incident queries look, independent of the display window.
 *
 * The incident list renders its newest ten entries (`lib/view.mjs`), so a 90-day collapse
 * of every run is paid for and thrown away. The collapse is also the single most expensive
 * query in the build: D1's window functions re-materialise the probe table several times,
 * and over 90 days `runs()` read 63,318 rows against 7,908 stored -- measured 2026-09-30.
 * The same query over 30 days read 14,563, a 4.3x saving, and still covers far more than
 * ten incidents at any realistic failure rate.
 *
 * Kept separate from `historyDays` on purpose: the day strip and the uptime figures are
 * genuinely a 90-day statement and must not shrink with this. Only the incident derivation
 * -- which is display-bounded -- is. Exported because the cron's nightly raw re-derivation
 * (`rebuildDerivedState`) maintains the runs over exactly this window.
 */
export const INCIDENT_LOOKBACK_DAYS = 30

/**
 * Read everything the snapshot needs, in parallel, bounded.
 *
 * Nothing here re-derives from the raw probe table — that is what made one build read
 * ~115,000 rows and forced the rebuild to be throttled to once an hour. Instead:
 *
 *   - The incident runs and the newest round come from the derived state
 *     (`probe_runs` / `latest_round`, migration 0009), which the maintenance call below
 *     has just folded the newest probes into. The runs are a handful of rows regardless
 *     of how long the failure history is; the rounds are one row per component.
 *   - The day strip comes from the `daily_stats` pre-aggregate (migration 0008), ~540
 *     rows that do not grow with probe volume. Today's row is refreshed first, since
 *     probes are still arriving for it; past rows are frozen. The refresh is
 *     deliberately not awaited in parallel with the reads -- the strip must see today's
 *     row, not the one from before the refresh.
 *
 * The maintenance is folded in here rather than left to the cron so that every build
 * path is self-healing: the cron rebuild, the cold-cache build on the first view after a
 * deploy, and the tests all arrive at a correct derived state without trusting that some
 * other caller ran it first. A build of the derived state is a handful of small indexed
 * reads — one run row, one round's worth of raw probes and one round row per component.
 */
export async function loadSnapshotData(store, config, { now = Date.now() } = {}) {
  const since = now - config.historyDays * DAY_MS
  const incidentSince = now - Math.min(config.historyDays, INCIDENT_LOOKBACK_DAYS) * DAY_MS
  const todayIndex = statusDayIndex(now)
  const todayStart = todayIndex * DAY_MS - STATUS_UTC_OFFSET_MS
  const todayEnd = todayStart + DAY_MS

  // Fold the probes that arrived since the last tick into the derived state, then drop
  // the runs that aged out of the incident window.
  await store.maintainDerivedState(COMPONENT_IDS, incidentSince)

  // Today's strip row is derived from today's probes; every older row is frozen. One bounded
  // scan (~144 rows at the ten-minute cadence), not the whole window.
  await store.refreshDailyStats(todayIndex, todayStart, todayEnd)

  const sinceIndex = statusDayIndex(since)
  const [dayCounts, rounds, runs, metrics, events] = await Promise.all([
    store.dayCountsFromStats(sinceIndex, since, STATUS_UTC_OFFSET_MS, COMPONENT_IDS),
    store.latestRounds(since),
    store.runSegments(),
    store.latestMetrics(),
    store.listEvents(50),
  ])
  return {
    since, dayCounts, rounds, runs, metrics, events,
  }
}

export async function buildWorkerSnapshot(store, config, opts = {}) {
  return assembleSnapshot(await loadSnapshotData(store, config, opts), config, opts)
}

/**
 * The snapshot served to a page view, from the cron-built cache.
 *
 * Why a cache and not a rebuild per request: the build reads the derived state, the day
 * strip and the metrics — a few hundred rows — but it also *writes* (the maintenance fold
 * and the strip refresh), and a rebuild per view would multiply that write load by
 * traffic. The cron already wakes every ten minutes to write the metrics, so it also
 * rebuilds the snapshot each tick (see `migrations/0006_snapshot_cache.sql`); a view
 * reads one row instead.
 *
 * The manual declaration is deliberately NOT cached. It is overlaid fresh here, on every
 * request, from a cheap `listEvents` -- so an operator's declaration still appears on the
 * public page the instant it is posted rather than at the next tick, and the "a human may
 * raise severity but never lower it" rule keeps being applied against the *current* probe
 * verdict. Everything else (probe rows, day counts, incidents, guardian figures) is stable
 * for up to one cron interval, which is the cadence it is measured at anyway.
 *
 * A missing or unreadable cache row falls back to a full build and stores it, so the very
 * first request after a deploy (or after a corrupt row) still renders.
 */
export async function buildCachedSnapshot(store, config, { now = Date.now() } = {}) {
  const cached = await store.readSnapshot()
  if (cached) return applyManual(cached.value, await store.listEvents(50), config, { now })

  // Cold cache: build once, store, and serve. The extra write is once per deploy.
  const data = await loadSnapshotData(store, config, { now })
  const built = assembleSnapshot(data, config, { now })
  // Store the core without the request-time manual block, so the cached bytes are the
  // expensive part only and never go stale on a per-view clock.
  const { manual, ...core } = built
  await store.writeSnapshot(built.generatedAt, core)
  return built
}

/**
 * Build (and return) the snapshot for the cron to store.
 *
 * Separate from `buildCachedSnapshot` because the cron must *always* rebuild -- serving it
 * the cached copy would mean it never refreshes the cache.
 */
export async function rebuildSnapshot(store, config, { now = Date.now() } = {}) {
  const data = await loadSnapshotData(store, config, { now })
  const built = assembleSnapshot(data, config, { now })
  const { manual, ...core } = built
  await store.writeSnapshot(now, core)
  return built
}

/**
 * Recompute the request-time half of the snapshot from fresh events.
 *
 * The stored core carries `probeOverall` and `probeNewestAt`, so the banner's severity rule
 * runs against the probe verdict from the cached build. `generatedAt` is refreshed: the page
 * reports when the data was assembled, and a reader acting on the page deserves the real
 * time even if the underlying probe rows are up to one cron interval old.
 */
function applyManual(core, events, config, { now }) {
  const probeOverall = core.probeOverall ?? 'grey'
  const active = events.find((e) => e.resolvedAt == null) ?? null
  const lastResolved = events.find((e) => e.resolvedAt != null) ?? null
  const probeNewestAt = core.probeNewestAt ?? null
  const { overall, manualState, mismatch } = overlayManual(probeOverall, active, lastResolved, { now, probeNewestAt })
  return {
    ...core,
    generatedAt: now,
    overall,
    manual: {
      active: active
        ? {
          id: active.id,
          severity: active.severity,
          state: manualState,
          reason: active.reason,
          components: parseComponents(active.component),
          startedAt: active.startedAt,
          createdBy: active.createdBy,
        }
        : null,
      state: manualState,
      mismatch,
      probeState: probeOverall,
    },
  }
}

export function assembleSnapshot(data, config, { now = Date.now() } = {}) {
  const {
    dayCounts = [], rounds = [], runs = [], events = [],
  } = data
  const metrics = data.metrics instanceof Map ? data.metrics : new Map()

  // component -> dayIndex -> {total, ok}, plus the earliest day each one was probed:
  // the span a figure covers is computed from that, never from the configured window.
  const daysBy = new Map()
  const totalsBy = new Map()
  const firstIndexBy = new Map()
  for (const row of dayCounts) {
    if (!daysBy.has(row.component)) daysBy.set(row.component, new Map())
    const idx = Number(row.day_index)
    daysBy.get(row.component).set(idx, { total: Number(row.total), ok: Number(row.ok) })
    const first = firstIndexBy.get(row.component)
    if (first === undefined || idx < first) firstIndexBy.set(row.component, idx)
    const t = totalsBy.get(row.component) ?? { total: 0, ok: 0 }
    t.total += Number(row.total)
    t.ok += Number(row.ok)
    totalsBy.set(row.component, t)
  }
  const todayIndex = dayIndexOf(now)
  const roundBy = new Map(rounds.map((r) => [r.component, r]))
  const runsBy = new Map()
  for (const r of runs) {
    if (!runsBy.has(r.component)) runsBy.set(r.component, [])
    runsBy.get(r.component).push(r)
  }

  const cnExpected = config.boce.enabled

  const components = COMPONENTS.map((component) => {
    const { id, label, note } = component
    const tolerance = toleratedFor(component, config)
    const isCn = id === 'site_cn'
    const staleAfterMs = cadenceFor(component, config) * 60_000 * STALE_AFTER_ROUNDS
    const dayMap = daysBy.get(id)
    const totals = totalsBy.get(id)

    const days = []
    for (let i = config.historyDays - 1; i >= 0; i--) {
      const idx = dayIndexOf(now - i * DAY_MS)
      const cnt = dayMap?.get(idx)
      // Same wiring as lib/snapshot.mjs: the CN row is driven by CN probes and has no
      // overseas reading; every other row is the reverse.
      const overseas = isCn ? 'grey' : (cnt ? stateFromCounts(cnt.ok, cnt.total, tolerance) : 'grey')
      const cn = isCn ? (cnt ? stateFromCounts(cnt.ok, cnt.total, tolerance) : 'grey') : 'grey'
      days.push({
        day: dayKeyOfIndex(idx),
        state: mergeDay({ overseas, cn, cnExpected: isCn ? cnExpected : false }),
        overseas,
        cn,
      })
    }

    const round = roundBy.get(id)
    let state = 'grey'
    if (round && !(staleAfterMs && now - Number(round.at) > staleAfterMs)) {
      state = stateFromCounts(Number(round.ok), Number(round.total), tolerance)
    }

    return {
      id,
      label,
      note,
      state,
      uptime: totals && totals.total > 0 ? totals.ok / totals.total : null,
      // How much of the window this row actually covers -- a row that started later
      // than the page says its own span, not the page's.
      windowDays: measuredWindowDays(firstIndexBy.get(id), todayIndex, config.historyDays),
      days,
    }
  })

  // The merged strip: the overseas reading capped by the CN sample. When no CN sample is
  // expected (BOCE_ENABLED unset) cnExpected is false and this is the overseas reading
  // alone -- an operator who chose not to ask, not a "no data". When it is expected, a
  // day with no sample is capped at amber rather than read green.
  const mergedDays = []
  const overseasDays = daysBy.get('site_overseas')
  const cnDays = daysBy.get('site_cn')
  for (let i = config.historyDays - 1; i >= 0; i--) {
    const idx = dayIndexOf(now - i * DAY_MS)
    const o = overseasDays?.get(idx)
    const c = cnDays?.get(idx)
    const overseas = o ? stateFromCounts(o.ok, o.total, 0) : 'grey'
    const cn = c ? stateFromCounts(c.ok, c.total, DEFAULT_TOLERATED_FAILURE_RATIO.boce) : 'grey'
    mergedDays.push({ day: dayKeyOfIndex(idx), state: mergeDay({ overseas, cn, cnExpected }), overseas, cn })
  }

  // Incidents, per component, over the derived runs. Rebuild the run objects the shared
  // rule expects. A failed run carries `n` and the error of its last probe — the only
  // two things `incidentsFromRuns` reads off a run's probes — so the failure rows are
  // reconstructed from the run itself and the old per-failure scan stays deleted.
  // Success runs only need a count, and only when the run is short enough to be absorbed
  // as a flap (an absorbed run is shorter than flapMs, so FLAP_ROUNDS + 1 probes at the
  // component's cadence bounds it); the cap keeps a healthy component's one long open
  // run from materialising thousands of unread dummy probes.
  const incidents = COMPONENTS.flatMap((component) => {
    const compRuns = runsBy.get(component.id) ?? []
    if (compRuns.length === 0) return []
    const cadenceMinutes = cadenceFor(component, config)
    const flapCap = FLAP_ROUNDS + 1
    const runsWithProbes = compRuns.map((r) => {
      const n = Number(r.n)
      const from = Number(r.from_at)
      const lastAt = Number(r.last_at)
      if (r.ok) {
        return { ok: true, from, lastAt, probes: Array.from({ length: Math.min(n, flapCap) }, () => ({ ok: true })) }
      }
      const lastError = r.last_error ?? null
      return {
        ok: false, from, lastAt,
        probes: Array.from({ length: n }, () => ({ ok: false, error: lastError })),
      }
    })
    return incidentsFromRuns(runsWithProbes, {
      component: component.id,
      gapMs: cadenceMinutes * 60_000 * GAP_ROUNDS,
      flapMs: cadenceMinutes * 60_000 * FLAP_ROUNDS,
    })
  }).map((i) => {
    const component = COMPONENTS.find((c) => c.id === i.component)
    return {
      ...i,
      label: component?.label ?? i.component,
      intervalMinutes: component ? cadenceFor(component, config) : config.probeIntervalMinutes,
    }
  }).sort((a, b) => b.startedAt - a.startedAt)

  const probeOverall = overallState(components.map((c) => c.state))
  const active = events.find((e) => e.resolvedAt == null) ?? null
  const lastResolved = events.find((e) => e.resolvedAt != null) ?? null
  const probeNewestAt = rounds.length > 0 ? Math.max(...rounds.map((r) => Number(r.at))) : null
  const { overall, manualState, mismatch } = overlayManual(probeOverall, active, lastResolved, { now, probeNewestAt })

  // The page's own span: the earliest reading any row has. The section header and the
  // incident window describe the period the page actually covers; a row that started
  // later still reports its own, shorter span.
  const allFirstIndexes = [...firstIndexBy.values()]
  const windowDays = allFirstIndexes.length > 0
    ? measuredWindowDays(Math.min(...allFirstIndexes), todayIndex, config.historyDays)
    : 0

  return {
    generatedAt: now,
    overall,
    // The probe verdict is always carried, even when a manual declaration outranks it.
    probeOverall,
    /**
     * The newest probe instant, carried so the request-time manual overlay can apply the
     * "declared recovered but probes still fail" rule against the *cached* build's probes.
     * Without it the overlay would have to read probes again, which is the cost this
     * cache exists to remove.
     */
    probeNewestAt,
    windowDays,
    manual: {
      active: active
        ? {
          id: active.id,
          severity: active.severity,
          state: manualState,
          reason: active.reason,
          /**
           * Parsed to register order and unknown ids dropped, so the page only ever
           * sees ids it can label — see `parseComponents`.
           */
          components: parseComponents(active.component),
          startedAt: active.startedAt,
          createdBy: active.createdBy,
        }
        : null,
      state: manualState,
      mismatch,
      probeState: probeOverall,
    },
    components,
    mergedDays,
    incidents,
    guardian: buildGuardian(metrics, totalsBy.get(HEALTH_COMPONENT), config, {
      now,
      // The same day counts `availability` is computed from, so the number and its
      // label cannot cover different periods.
      availabilityDays: measuredWindowDays(
        firstIndexBy.get(HEALTH_COMPONENT), todayIndex, config.historyDays,
      ),
    }),
  }
}

/**
 * The data-guardian figures, from the newest metric row per key.
 *
 * The origin heartbeat is folded in here rather than given its own table: it writes
 * fixed metric keys, so it can never become a second content channel, and a stale
 * heartbeat renders "—" like every other unreadable number.
 */
function buildGuardian(metrics, healthTotals, config, { now, availabilityDays = 0 }) {
  const value = (key) => (metrics.get(key) ? metrics.get(key).value : null)

  const availability = healthTotals && healthTotals.total > 0
    ? healthTotals.ok / healthTotals.total
    : null

  const heartbeatAt = asNumber(value('origin.heartbeat_at'))
  const fresh = heartbeatAt !== null && now - heartbeatAt <= config.heartbeatStaleMs
  const postgresOk = fresh ? asNumber(value('origin.postgres_ok')) : null
  const postgresLatency = fresh ? asNumber(value('origin.postgres_latency_ms')) : null
  const diskUsed = fresh ? asNumber(value('origin.disk_used_pct')) : null
  const diskFree = fresh ? asNumber(value('origin.disk_free_gb')) : null

  return {
    accounts: asNumber(value('hrt.accounts')),
    doses: asNumber(value('hrt.doses')),
    selfDeletions: asNumber(value('hrt.self_deletions')),
    commentUsers: asNumber(value('comments.users')),
    comments: asNumber(value('comments.comments')),
    stories: asNumber(value('stories.preserved')),
    visitsSite: asNumber(value('visits.site')),
    visitsTracker: asNumber(value('visits.tracker')),
    visitsHint: config.cloudflare ? '最近 24 小时' : '',
    availability: availability === null ? null : `${(availability * 100).toFixed(3)}%`,
    // Carried as a number too, so copy that names the figure (the page description)
    // states the same span as the hint rather than a different one.
    availabilityDays,
    // The span comes from the days behind the figure, not from the configured window:
    // a service four days old must not print "最近 90 天".
    availabilityHint: availability === null
      ? '尚无足够的探测记录'
      : `最近 ${availabilityDays} 天本页探测成功率`,
    // Facts only the origin can see. null when the heartbeat is absent or stale.
    origin: {
      stale: !fresh,
      postgresOk: postgresOk === null ? null : postgresOk === 1,
      postgresLatencyMs: postgresLatency,
      diskUsedPct: diskUsed,
      diskFreeGb: diskFree,
    },
  }
}

function asNumber(entry) {
  if (entry === null || entry === undefined) return null
  const n = Number(entry)
  return Number.isFinite(n) ? n : null
}
