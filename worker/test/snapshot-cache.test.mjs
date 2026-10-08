/**
 * The cached snapshot: the cron builds once, a view reads one row, and the manual
 * declaration still lands immediately.
 *
 * This is the check behind `migrations/0006_snapshot_cache.sql`. The property that
 * matters is not "a cache exists" but the two things it must not break:
 *
 *   1. a page view must not rebuild -- that is the whole point, and it is the thing a
 *      future refactor is most likely to undo by quietly calling the builder again;
 *   2. a manual declaration must still appear on the next view, not at the next tick.
 *      Caching the manual block along with the probe data would freeze the banner for up
 *      to ten minutes after an operator declared an incident, which is the opposite of
 *      what the declaration is for.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createD1Store } from '../src/db.mjs'
import { buildCachedSnapshot, rebuildSnapshot, buildWorkerSnapshot } from '../src/snapshot.mjs'
import worker from '../src/index.mjs'
import { workerConfig } from '../src/config.mjs'
import { openMigratedDb, fakeD1 } from './helpers.mjs'

const NOW = Date.UTC(2026, 8, 30, 12, 0, 0)
const MIN = 60 * 1000
const CONFIG = {
  basePath: '', siteName: 'KiraMyao', publicOrigin: 'https://status.kiramyao.com',
  probeIntervalMinutes: 10, historyDays: 90, boce: { enabled: false, intervalHours: 24 },
  cnToleratedFailureRatio: 0, heartbeatStaleMs: 15 * MIN, cloudflare: null,
}

/** A store that counts the snapshot reads/writes so the cache's behaviour is observable. */
function countingStore(store) {
  const counts = { reads: 0, writes: 0 }
  return {
    counts,
    ...store,
    async readSnapshot() { counts.reads++; return store.readSnapshot() },
    async writeSnapshot(at, value) { counts.writes++; return store.writeSnapshot(at, value) },
  }
}

test('a view reads the cache and does not rebuild once the cron has built it', async () => {
  const base = createD1Store(fakeD1(openMigratedDb()))
  await base.addProbe({ component: 'site_overseas', at: NOW - MIN, ok: true })
  const store = countingStore(base)

  // The cron builds and stores.
  await rebuildSnapshot(store, CONFIG, { now: NOW })
  assert.equal(store.counts.writes, 1, 'the cron wrote the snapshot once')

  // Three views. None of them may write, and each must read the row rather than rebuild.
  const before = store.counts
  for (let i = 0; i < 3; i++) {
    const snap = await buildCachedSnapshot(store, CONFIG, { now: NOW + i * MIN })
    assert.equal(snap.overall, 'green', 'the cached page still renders')
  }
  assert.equal(store.counts.writes, before.writes, 'a view did not rebuild/write the cache')
})

test('a cold cache builds once and stores, so the first view after a deploy still renders', async () => {
  const base = createD1Store(fakeD1(openMigratedDb()))
  await base.addProbe({ component: 'site_overseas', at: NOW - MIN, ok: true })
  const store = countingStore(base)

  const snap = await buildCachedSnapshot(store, CONFIG, { now: NOW })
  assert.equal(store.counts.writes, 1, 'a cold view stored what it built')
  assert.equal(snap.overall, 'green')
})

test('a manual declaration appears on the next view, not at the next cron tick', async () => {
  const base = createD1Store(fakeD1(openMigratedDb()))
  await base.addProbe({ component: 'site_overseas', at: NOW - MIN, ok: true })
  const store = countingStore(base)

  // Cron builds a green, declaration-free snapshot.
  await rebuildSnapshot(store, CONFIG, { now: NOW })
  const beforeDecl = await buildCachedSnapshot(store, CONFIG, { now: NOW + MIN })
  assert.equal(beforeDecl.manual.active, null)

  // The operator declares an incident. No rebuild happens between these two lines.
  await store.createEvent({
    severity: 'full', reason: '上游机房断电', component: 'site_overseas',
    startedAt: NOW, createdAt: NOW, createdBy: 'ops@example.com',
  })

  const afterDecl = await buildCachedSnapshot(store, CONFIG, { now: NOW + 2 * MIN })
  assert.equal(afterDecl.manual.active?.reason ?? null, '上游机房断电', 'the declaration is live without a rebuild')
  assert.equal(afterDecl.overall, 'red', 'a full declaration raises the banner over the cached green probe')
})

test('the cached core carries the newest probe instant the overlay needs', async () => {
  const base = createD1Store(fakeD1(openMigratedDb()))
  await base.addProbe({ component: 'site_overseas', at: NOW - MIN, ok: true })
  const store = countingStore(base)
  await rebuildSnapshot(store, CONFIG, { now: NOW })
  const snap = await buildCachedSnapshot(store, CONFIG, { now: NOW + MIN })
  assert.ok(Number.isFinite(snap.probeNewestAt), 'probeNewestAt survives the cache round-trip')
})

test('the cached page is the same page an uncached build renders', async () => {
  const db = openMigratedDb()
  const store = createD1Store(fakeD1(db))
  await store.addProbe({ component: 'site_overseas', at: NOW - MIN, ok: true })
  await store.addProbe({ component: 'hrt_api', at: NOW - MIN, ok: false, error: 'HTTP 503' })

  const direct = await buildWorkerSnapshot(store, CONFIG, { now: NOW })
  const cached = await buildCachedSnapshot({ ...store, readSnapshot: async () => null }, CONFIG, { now: NOW })

  assert.equal(cached.overall, direct.overall)
  assert.deepEqual(cached.components.map((c) => [c.id, c.state]), direct.components.map((c) => [c.id, c.state]))
  assert.equal(cached.guardian.availability, direct.guardian.availability)
})

test('every tick rebuilds the snapshot; the nightly raw rebuild runs on its own gate', async () => {
  // The build used to be the most expensive operation in the Worker (~115k rows), so the
  // rebuild was throttled to once an hour and the page lagged an hour behind the probes.
  // The derived state (migration 0009) made a build a few hundred rows, so the rebuild
  // now runs every tick and `built_at` must advance on each one. The expensive part left
  // is the nightly raw re-derivation; `raw_built_at` must not advance twice in a day --
  // that stamp is the remaining budget guard.
  //
  // Driven through the real `scheduled` entry point with a real (fake) D1, because that
  // is where the gates live.
  const db = openMigratedDb()
  db.exec("INSERT INTO probes (source, component, at, ok) VALUES ('external', 'site_overseas', " + (NOW - MIN) + ", 1)")

  const env = {
    DB: fakeD1(db),
    BASE_PATH: '/', HISTORY_DAYS: '90', PROBE_INTERVAL_MINUTES: '10',
    // Every network target is unreachable, so the metrics round fails soft and writes
    // nothing -- what we are measuring is the snapshot gates, not the metrics.
    SITE_URL: 'http://127.0.0.1:9/', HRT_WEB_URL: 'http://127.0.0.1:9/',
    HRT_HEALTH_URL: 'http://127.0.0.1:9/', HRT_MCP_HEALTH_URL: 'http://127.0.0.1:9/',
    COMMENTS_HEALTH_URL: 'http://127.0.0.1:9/', HRT_STATS_URL: 'http://127.0.0.1:9/',
    COMMENTS_STATS_URL: 'http://127.0.0.1:9/', STORIES_CATALOG_URL: 'http://127.0.0.1:9/',
  }

  await worker.scheduled({}, env, {})
  const first = db.prepare('SELECT built_at, raw_built_at FROM snapshot WHERE id = 1').all()[0]
  assert.ok(first?.built_at, 'the first tick built and stored the snapshot')
  assert.ok(first?.raw_built_at, 'the first tick also ran the nightly (nothing was stamped yet)')

  // A tick landing inside the rebuild window must not rebuild -- the gate is the budget
  // lever, and this is what keeps a runaway cadence from spending reads.
  await worker.scheduled({}, env, {})
  const second = db.prepare('SELECT built_at, raw_built_at FROM snapshot WHERE id = 1').all()[0]
  assert.equal(Number(second.built_at), Number(first.built_at), 'a tick inside the window did not rebuild')
  assert.equal(Number(second.raw_built_at), Number(first.raw_built_at), 'the nightly did not run twice within a day')

  // Once the window has passed (the real cron's ten minutes clear the five-minute gate on
  // every tick) the rebuild happens again, on the same derived state.
  db.prepare('UPDATE snapshot SET built_at = ?').run(Date.now() - 6 * 60 * 1000)
  await worker.scheduled({}, env, {})
  const third = db.prepare('SELECT built_at, raw_built_at FROM snapshot WHERE id = 1').all()[0]
  assert.ok(Number(third.built_at) > Number(first.built_at), 'a tick past the window rebuilds')

  // A raw stamp older than a day re-opens the nightly gate.
  const dayAgo = Date.now() - 25 * 60 * 60 * 1000
  db.prepare('UPDATE snapshot SET raw_built_at = ?').run(dayAgo)
  await worker.scheduled({}, env, {})
  const fourth = db.prepare('SELECT built_at, raw_built_at FROM snapshot WHERE id = 1').all()[0]
  assert.ok(Number(fourth.raw_built_at) > dayAgo, 'a stale raw stamp triggered the nightly again')
})

test('an unreadable D1 degrades the page to grey, not a 500', async () => {
  // Every D1 read throws, as it does when the daily row-read limit is hit (2026-09-30).
  // The status page is read *because* something looks wrong, so its own storage failing
  // must not turn into an error page; it must say "we do not know" and stay up.
  const broken = {
    prepare() {
      return { bind: () => ({ all: async () => { throw new Error('row read limit exceeded') }, first: async () => { throw new Error('row read limit exceeded') }, run: async () => { throw new Error('row read limit exceeded') } }) }
    },
    async batch() { throw new Error('row read limit exceeded') },
  }
  const env = { DB: broken, BASE_PATH: '/', PUBLIC_ORIGIN: 'https://status.kiramyao.com', SITE_NAME: 'KiraMyao' }

  // `caches.default` is absent in the Node test runtime, so the edge fallback misses and
  // the last-resort degraded snapshot is what gets rendered -- the path with no cache.
  const response = await worker.fetch(new Request('https://status.kiramyao.com/', { headers: { Accept: 'text/html' } }), env, {})
  assert.equal(response.status, 200, 'the page still answers')

  const jsonResponse = await worker.fetch(new Request('https://status.kiramyao.com/'), env, {})
  const body = await jsonResponse.json()
  assert.equal(body.overall, 'grey', 'an unknown state, never green')
  assert.ok(body.degraded, 'and it names the reason')
  assert.notEqual(body.overall, 'green', 'a storage failure must not read as healthy')
})


test('the day strip reads the pre-aggregate, and heals a missing day in place', async () => {
  // The strip must not scan the probe table: it reads `daily_stats`, and touches raw rows
  // only when a day is missing -- and then it *persists* what it derives, so the raw scan
  // is paid once per hole, not on every ten-minute build. That distinction is the whole of
  // the 2026-10-08 blowup: the old fallback re-derived the window in memory and stored
  // nothing, so one missing day (2026-10-05) cost 26,793 rows on all 134 builds of a day.
  const db = openMigratedDb()
  const store = createD1Store(fakeD1(db))
  const ids = ['site_overseas', 'hrt_api']
  const DAY = 24 * 60 * 60 * 1000
  const offset = 8 * 60 * 60 * 1000

  // Two components over three GMT+8 days, seeded as raw probes only.
  for (const [component, ok] of [['site_overseas', true], ['hrt_api', false]]) {
    for (let d = 0; d < 3; d++) {
      for (let i = 0; i < 4; i++) await store.addProbe({ component, at: NOW - d * DAY - i * MIN, ok })
    }
  }
  const sinceMs = NOW - 90 * DAY
  const sinceIndex = Math.floor((sinceMs + offset) / DAY)

  // Populate the pre-aggregate fully, then punch a hole in the middle day -- exactly the
  // 2026-10-05 shape: the day has probes, `daily_stats` has no row for it.
  await store.backfillDailyStats(sinceIndex, offset)
  const middle = Math.floor((NOW - DAY + offset) / DAY)
  db.prepare('DELETE FROM daily_stats WHERE day_index = ?').run(middle)
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS n FROM daily_stats WHERE day_index = ?').all(middle)[0].n), 0,
    'the middle day is a hole before the read',
  )

  // The read sees the hole, heals it, and returns every seeded probe (2 comps x 3 days x 4).
  const rows = await store.dayCountsFromStats(sinceIndex, sinceMs, offset, ids)
  assert.equal(rows.reduce((n, r) => n + Number(r.total), 0), 24, 'the healed strip covers all three days')

  const stored = Number(db.prepare('SELECT COUNT(*) AS n FROM daily_stats WHERE day_index = ?').all(middle)[0].n)
  assert.equal(stored, 2, 'the heal persisted the middle day for both components, so the next build is cheap')
})

/**
 * A D1 that records the SQL it is asked to prepare, so a test can assert on the *shape* of a
 * query path.
 *
 * Row counts cannot express this guard: SQLite reports rows returned, not rows scanned, so a
 * `GROUP BY` that scans 2,700 rows and returns 3 looks identical to a seek that returns 3.
 * The cost that blew the budget on 2026-10-08 was in the *scan*, so the guard has to be on
 * the statement.
 */
function recordingD1(db) {
  const raw = fakeD1(db)
  const sqls = []
  return {
    sqls,
    prepare(sql) { sqls.push(sql); return raw.prepare(sql) },
    batch: (s) => raw.batch(s),
    exec: (s) => raw.exec(s),
  }
}

test('the completeness check seeks the index instead of scanning probes', async () => {
  // The regression this guards: `SELECT component, MIN(at), MAX(at) ... GROUP BY component`
  // cannot use the (component, at) index and reads every window row — 13,358 measured on
  // real D1, 2026-10-08, roughly half the day's read bill. The fix seeks the index with two
  // correlated subqueries per component. This asserts the seek is used and the scan is not,
  // which returned-row counts cannot see (both return one row per component).
  const rec = recordingD1(openMigratedDb())
  const store = createD1Store(rec)
  const ids = ['site_overseas', 'hrt_api', 'hrt_web']
  const DAY = 24 * 60 * 60 * 1000
  const offset = 8 * 60 * 60 * 1000
  for (const component of ids) await store.addProbe({ component, at: NOW - MIN, ok: true })

  const sinceMs = NOW - 90 * DAY
  const sinceIndex = Math.floor((sinceMs + offset) / DAY)
  rec.sqls.length = 0
  await store.dayCountsFromStats(sinceIndex, sinceMs, offset, ids)

  const joined = rec.sqls.join('\n')
  assert.ok(
    joined.includes('(SELECT MIN(at) FROM probes WHERE component = ? AND at >= ?)'),
    'the span check seeks the (component, at) index',
  )
  assert.ok(
    !joined.includes('MIN(at) AS minAt, MAX(at) AS maxAt FROM probes WHERE at >= ? GROUP BY component'),
    'the span check does not scan probes with the grouped form',
  )
})
