/**
 * The Worker entry point: the public page, the admin, the heartbeat, and the cron.
 *
 * The Node service stays untouched and running; this is the parallel implementation the
 * origin swaps onto once verified. The page render is the same lib/view.mjs the Node
 * service uses, so the rows, wording and footer cannot drift.
 */
import { workerConfig } from './config.mjs'
import { createD1Store } from './db.mjs'
import {
  buildCachedSnapshot, rebuildSnapshot, HEALTH_COMPONENT, INCIDENT_LOOKBACK_DAYS,
} from './snapshot.mjs'
import { STATUS_UTC_OFFSET_MS, statusDayIndex } from '../../lib/aggregate.mjs'
import { runWorkerMetricsRound } from './probe.mjs'
import { handleAdmin } from './admin.mjs'
import { handleHeartbeat } from './heartbeat.mjs'
import { handleProbeIngest } from './ingest.mjs'
import {
  SECURITY_HEADERS, json, text, html, stripBasePath,
} from './http.mjs'
import {
  renderPage, renderHistory, renderRobots, renderSitemap,
} from '../../lib/view.mjs'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * How often the cached snapshot may be rebuilt, in minutes.
 *
 * The cron ticks every ten minutes and the build now runs on every tick: since the
 * derived state (migration 0009) the build reads a few hundred rows -- the collapsed
 * runs, one round row per component, the day strip -- instead of the ~115,000 its raw
 * re-derivations cost on 2026-10-02. At 144 rebuilds a day that is well under 100k rows,
 * against D1's 5M free-tier limit, so the page no longer lags an hour behind the probes.
 *
 * The knob must sit strictly BELOW the cron cadence, not on it: a tick fires on the wall
 * clock while `built_at` is written a moment into the tick, so an equal gate would find
 * every second tick marginally early and skip it -- rebuilding every twenty minutes
 * while meaning ten. Five minutes makes every tick due; raising it is the budget lever
 * if the probe table's growth ever pushes the daily cost up again.
 */
const SNAPSHOT_REBUILD_MINUTES = 5

/**
 * How often the derived state is re-derived from the raw probe table, wholesale.
 *
 * The incremental fold (`maintainDerivedState`) trusts its own bookkeeping; this nightly
 * pass is the drift net that makes that trust affordable. It runs the one expensive
 * query left (the runs collapse over the incident window, ~75k rows) once a day, which
 * is ~1.5% of the daily budget -- the price of never having to trust the fold for more
 * than a day. Also where the daily housekeeping lives (prune, metrics collapse, day
 * backfill): every one of them is age-driven, and a day is far finer than any of their
 * windows need.
 */
const RAW_REBUILD_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Served by the [assets] binding; listed so a checkout without it still 404s cleanly.
 * `og.png` is the social card, not an icon, but the binding serves it the same way
 * and it must be listed here or the fall-through handler answers for it.
 */
const ICON_PATHS = new Set([
  '/favicon-32.png', '/apple-touch-icon.png', '/icon-192.png', '/icon-512.png',
  '/og.png',
])

export default {
  async fetch(request, env, ctx) {
    const config = workerConfig(env)
    const store = createD1Store(env.DB)
    const url = new URL(request.url)
    const path = stripBasePath(url.pathname, config)
    if (path === null) return text(404, 'not found')

    // Admin first, and only ever through the verified handler. No redirect here: a
    // failed assertion is a 403.
    if (path === '/admin' || path.startsWith('/admin/')) {
      return handleAdmin(request, env, config, store)
    }

    if (path === '/heartbeat') {
      if (request.method !== 'POST') return text(405, 'method not allowed', { Allow: 'POST' })
      return handleHeartbeat(request, env, config, store)
    }

    // The out-of-zone prober's report. Its own bearer token and its own closed schema;
    // a bad token is a 401 response, never a redirect.
    if (path === '/ingest/probe') {
      if (request.method !== 'POST') return text(405, 'method not allowed', { Allow: 'POST' })
      return handleProbeIngest(request, env, store, config)
    }

    if (path === '/health') return health(config, store)

    if (path === '/') {
      const wantsHtml = (request.headers.get('Accept') ?? '').includes('text/html')
      // The snapshot is rebuilt every cron tick now, so the cache only bridges the gap
      // between ticks. Two minutes keeps a viewer inside the same probe round without
      // ever presenting data a full tick older than the one before it.
      const cache = { 'Cache-Control': 'public, max-age=120' }
      const snapshot = await snapshotOrStale(request, store, config, ctx)
      if (!wantsHtml) return json(200, snapshot, cache)
      return html(200, renderPage(snapshot, config), cache)
    }

    if (path === '/history.json') {
      const snapshot = await snapshotOrStale(request, store, config)
      return new Response(renderHistory(snapshot, config), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=120', ...SECURITY_HEADERS },
      })
    }

    if (path === '/robots.txt') return text(200, renderRobots(config), { 'Cache-Control': 'public, max-age=3600' })
    if (path === '/sitemap.xml') {
      return new Response(renderSitemap(config), {
        status: 200,
        headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600', ...SECURITY_HEADERS },
      })
    }

    if (ICON_PATHS.has(path)) {
      if (env.ASSETS) return env.ASSETS.fetch(request)
      return text(404, 'not found')
    }

    return text(404, 'not found')
  },

  /**
   * Every ten minutes. Each job is independently guarded, the same way server.mjs
   * guards its loops: a failing job must not stop the others, and nothing here blocks
   * the page rendering (which happens per request and never here).
   *
   * There is deliberately NO inbound probe round. A Worker subrequest to a hostname in
   * its own zone that proxies to a real origin times out, so every run recorded a fixed
   * set of false reds -- fabricated failures accumulating in D1 every ten minutes. The
   * measurement now comes from an out-of-zone prober through POST /ingest/probe
   * (worker/src/ingest.mjs); the cron records only what it can actually observe.
   * runWorkerProbeRound is kept for the freshness tests, which run against a local
   * origin and never against the zone.
   */
  async scheduled(controller, env, ctx) {
    const config = workerConfig(env)
    const store = createD1Store(env.DB)
    const now = Date.now()

    try {
      await runWorkerMetricsRound(store, config, { now })
    } catch (error) {
      console.error('metrics round failed: ' + (error?.message ?? error))
    }

    // Build and store the snapshot on every tick, after the metrics land so the guardian
    // figures in the stored snapshot are this round's. A page view then reads one row.
    // The build is cheap now (a few hundred rows, see SNAPSHOT_REBUILD_MINUTES); what
    // remains expensive is the nightly raw re-derivation, so the housekeeping (prune,
    // metrics collapse, day backfill) rides on the nightly gate rather than the tick.
    try {
      const { builtAt, rawBuiltAt } = await store.snapshotStamps()
      const nightlyDue = rawBuiltAt === null || now - rawBuiltAt >= RAW_REBUILD_MAX_AGE_MS
      if (nightlyDue) {
        const incidentSince = now - Math.min(config.historyDays, INCIDENT_LOOKBACK_DAYS) * DAY_MS
        // Fill any day the pre-aggregate is missing before anything reads it. Idempotent
        // and cheap once filled, and it is what keeps history from rendering grey after
        // the table is introduced or a gap is imported.
        try {
          await store.backfillDailyStats(
            statusDayIndex(now - config.historyDays * DAY_MS), STATUS_UTC_OFFSET_MS,
          )
        } catch (error) {
          console.error('daily stats backfill failed: ' + (error?.message ?? error))
        }
        try {
          await store.rebuildDerivedState(incidentSince)
        } catch (error) {
          console.error('derived state rebuild failed: ' + (error?.message ?? error))
        }
        try {
          await store.prune(now - config.historyDays * DAY_MS)
        } catch (error) {
          console.error('prune failed: ' + (error?.message ?? error))
        }
        try {
          await store.collapseMetrics()
        } catch (error) {
          console.error('metrics collapse failed: ' + (error?.message ?? error))
        }
      }
      const due = nightlyDue || builtAt === null
        || now - builtAt >= SNAPSHOT_REBUILD_MINUTES * 60_000
      if (due) {
        await rebuildSnapshot(store, config, { now })
        if (nightlyDue) {
          try {
            await store.markRawRebuilt(now)
          } catch (error) {
            console.error('raw stamp failed: ' + (error?.message ?? error))
          }
        }
      }
    } catch (error) {
      console.error('snapshot rebuild failed: ' + (error?.message ?? error))
    }
  },
}

/**
 * Liveness, reporting the age of the newest probe rather than just "ok" -- a Worker
 * that is up but whose cron stopped is not healthy. Same shape as the Node route.
 */
async function health(config, store, now = Date.now()) {
  const newest = await store.latestProbe(HEALTH_COMPONENT)
  const ageMs = newest ? now - Number(newest.at) : null
  const healthy = ageMs !== null && ageMs < config.probeIntervalMinutes * 60_000 * 3
  return json(healthy ? 200 : 503, {
    ok: healthy,
    service: 'status',
    newest_probe_age_ms: ageMs,
    boce_enabled: config.boce.enabled,
  })
}

/**
 * The snapshot, or the last one the edge saw if D1 cannot be read.
 *
 * A status page is read *because* something looks wrong, so it is the one Worker that must
 * not answer 500 when its own storage is unavailable. D1 can be unreadable for reasons that
 * have nothing to do with the services on the page: the daily free-tier row-read limit
 * (hit on 2026-09-30), an outage, a quota block. In every one of those cases the honest
 * answer is the most recent snapshot we have, clearly older, rather than an error page that
 * says nothing about the services the reader came to check.
 *
 * The fallback is a Cloudflare edge cache entry, written whenever a real snapshot is served
 * and read only when the live build throws. `caches.default` is per-colo and best-effort --
 * a miss is possible after a cold colo or a purge -- so a miss falls through to the last
 * resort below. Neither path writes to D1, so this cannot itself consume the budget it
 * exists to protect.
 */
async function snapshotOrStale(request, store, config, ctx) {
  try {
    const snapshot = await buildCachedSnapshot(store, config)
    // Keep the last good one at the edge so a later D1 failure has something to serve.
    // `ctx.waitUntil` so this never delays the response, and a failure here is harmless.
    if (ctx?.waitUntil) ctx.waitUntil(rememberStale(request, config, snapshot))
    return snapshot
  } catch (error) {
    console.error('snapshot read failed, trying edge cache: ' + (error?.message ?? error))
  }

  try {
    const stale = await caches.default.match(staleKey(request, config))
    if (stale) {
      // A stale snapshot must not be mistaken for a current one: the `stale` flag is what
      // lets the page say so instead of presenting old data as live.
      const body = await stale.json()
      return { ...body, stale: true }
    }
  } catch (error) {
    console.error('edge cache read failed: ' + (error?.message ?? error))
  }

  // Nothing cached and D1 is unreadable. This is a genuine "we do not know", and saying so
  // is better than a bare 500 -- but it must never look like a healthy page, so the state
  // is grey and the reason is named.
  return {
    generatedAt: Date.now(),
    overall: 'grey',
    probeOverall: 'grey',
    windowDays: 0,
    degraded: '数据暂不可用（存储读取受限），已降级显示。',
    manual: { active: null, state: 'grey', mismatch: null, probeState: 'grey' },
    components: [],
    mergedDays: [],
    incidents: [],
    guardian: {},
  }
}

/** Store a good snapshot at the edge for the fallback path. Best-effort; never throws. */
async function rememberStale(request, config, snapshot) {
  try {
    await caches.default.put(staleKey(request, config), new Response(JSON.stringify(snapshot), {
      headers: { 'Content-Type': 'application/json' },
    }))
  } catch (error) {
    console.error('edge cache write failed: ' + (error?.message ?? error))
  }
}

/** The cache key the fallback snapshot is stored under. One per origin, host-agnostic. */
function staleKey(request, config) {
  return new Request(`https://${config.publicOrigin.replace(/^https?:\/\//, '')}/__stale-snapshot`)
}
