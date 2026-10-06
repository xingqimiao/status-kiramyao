/**
 * The derived state: probe_runs and latest_round, maintained incrementally.
 *
 * The cron used to re-derive the incident runs and the newest round from the raw probe
 * table on every rebuild — the queries that made one build read ~115,000 rows and forced
 * the rebuild to be throttled to once an hour. These tests pin the replacement: the same
 * collapsed runs, maintained from the probes that arrived since the last tick, with the
 * nightly raw rebuild as the drift net.
 *
 * The property that matters is stated in `rebuildDerivedState`'s test: on data that lies
 * inside the window, the incremental state must equal what the raw SQL derives. Everything
 * else pins the merge rule (extend-or-close), idempotence, the window prune, and the one
 * documented ceiling (a re-ingested round that changed outcome stays stale until the
 * nightly rebuild).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createStore } from '../../lib/db.mjs'
import { createD1Store } from '../src/db.mjs'
import { openMigratedDb, fakeD1 } from './helpers.mjs'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const MIN = 60 * 1000
const NOW = Date.UTC(2026, 9, 6, 12, 0, 0)

/** The incident window's floor, the same expression loadSnapshotData uses. */
const FLOOR = NOW - 30 * DAY

const COMPONENTS = ['site_overseas', 'hrt_web', 'hrt_api', 'hrt_mcp', 'comments_api', 'site_cn']

function setup() {
  const db = openMigratedDb()
  const lib = createStore(db)
  const d1 = fakeD1(db)
  const store = createD1Store(d1)
  return { db, lib, store, d1 }
}

async function segments(store, since = NOW - 90 * DAY) {
  const runs = await store.runSegments()
  const rounds = await store.latestRounds(since)
  return { runs, rounds }
}

const runKey = (r) => `${r.component}|${r.ok}|${r.from_at}|${r.last_at}|${r.n}|${r.last_error ?? null}`
const runsKeyed = (runs) => runs.map(runKey).sort()

test('cold maintenance derives the same runs and rounds the raw SQL does', async () => {
  const { lib, store } = setup()
  for (let i = 0; i < 10; i++) {
    lib.addProbe({ component: 'hrt_web', at: NOW - i * 30 * MIN, ok: true, statusCode: 200 })
  }
  // A closed failure: two fails, then a recovery.
  lib.addProbe({ component: 'hrt_api', at: NOW - 3 * HOUR, ok: false, error: 'HTTP 502' })
  lib.addProbe({ component: 'hrt_api', at: NOW - 2.5 * HOUR, ok: false, error: 'HTTP 502' })
  lib.addProbe({ component: 'hrt_api', at: NOW - 2 * HOUR, ok: true, statusCode: 200 })

  await store.maintainDerivedState(COMPONENTS, FLOOR)

  // The page reads rounds through the display window's `since`, so compare through it.
  // Row order is unspecified on both sides (scan order vs primary-key order).
  const since = NOW - 90 * DAY
  const expectedRuns = await store.runs(FLOOR)
  const expectedRounds = await store.newestRounds(since)
  const state = await segments(store, since)
  assert.deepEqual(runsKeyed(state.runs), runsKeyed(expectedRuns), 'runs match the raw collapse')
  assert.deepEqual(
    state.rounds.map((r) => `${r.component}|${r.at}|${r.total}|${r.ok}`).sort(),
    expectedRounds.map((r) => `${r.component}|${r.at}|${r.total}|${r.ok}`).sort(),
    'rounds match the raw newest-round query',
  )
})

test('a new round with the same ok extends the open run; a failing round closes it', async () => {
  const { lib, store } = setup()
  lib.addProbe({ component: 'hrt_web', at: NOW - 2 * 30 * MIN, ok: true })
  lib.addProbe({ component: 'hrt_web', at: NOW - 30 * MIN, ok: true })
  await store.maintainDerivedState(COMPONENTS, FLOOR)

  lib.addProbe({ component: 'hrt_web', at: NOW, ok: true })
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  let runs = await store.runSegments()
  assert.equal(runs.length, 1, 'the green run is still one run')
  assert.equal(runs[0].n, 3, 'the round was folded in, not appended as a second run')
  assert.equal(runs[0].last_at, NOW)

  lib.addProbe({ component: 'hrt_web', at: NOW + 10 * MIN, ok: false, error: 'HTTP 503' })
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  runs = await store.runSegments()
  assert.equal(runs.length, 2, 'the failure opened a second run')
  assert.equal(runs[1].ok, 0)
  assert.equal(runs[1].last_error, 'HTTP 503', 'the failed run carries its last error')
})

test('a tail with several ok transitions produces one run per transition', async () => {
  const { lib, store } = setup()
  lib.addProbe({ component: 'hrt_web', at: NOW - 60 * MIN, ok: true })
  await store.maintainDerivedState(COMPONENTS, FLOOR)

  lib.addProbe({ component: 'hrt_web', at: NOW - 30 * MIN, ok: false, error: 'a' })
  lib.addProbe({ component: 'hrt_web', at: NOW - 20 * MIN, ok: true })
  lib.addProbe({ component: 'hrt_web', at: NOW - 10 * MIN, ok: false, error: 'b' })
  await store.maintainDerivedState(COMPONENTS, FLOOR)

  const runs = await store.runSegments()
  assert.deepEqual(
    runs.map((r) => [r.ok, r.n, r.last_error]),
    [[1, 1, null], [0, 1, 'a'], [1, 1, null], [0, 1, 'b']],
  )
})

test('maintenance is idempotent — running it twice never doubles n', async () => {
  const { lib, store } = setup()
  lib.addProbe({ component: 'hrt_web', at: NOW - 30 * MIN, ok: true })
  lib.addProbe({ component: 'hrt_web', at: NOW, ok: true })
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const once = await segments(store)
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const twice = await segments(store)
  assert.deepEqual(twice, once, 'the second maintenance changed nothing')
})

test('probes older than the window never enter the derived state', async () => {
  const { lib, store } = setup()
  lib.addProbe({ component: 'hrt_web', at: NOW - 100 * DAY, ok: true })
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const state = await segments(store)
  assert.equal(state.runs.length, 0, 'a run entirely below the floor is not kept')
  assert.deepEqual(state.rounds, [], 'no round is offered below the window')
})

test('the window prune drops closed runs that aged out but keeps the open straddler', async () => {
  const { lib, store } = setup()
  // A failure closed before the later floor, then a green run that will straddle it.
  lib.addProbe({ component: 'hrt_web', at: NOW - 40 * DAY, ok: false, error: 'old' })
  for (let i = 0; i < 20 * 48; i++) {
    lib.addProbe({ component: 'hrt_web', at: NOW - 20 * DAY + i * 30 * MIN, ok: true })
  }
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const laterFloor = NOW - 10 * DAY
  await store.maintainDerivedState(COMPONENTS, laterFloor)

  const runs = await store.runSegments()
  assert.equal(runs.length, 1, 'the aged-out failure run was pruned')
  // The open run keeps its true start and full count. That is the documented ceiling:
  // the raw SQL clips both to the window; the maintained run does not, and the incident
  // rule only reads the start of a run this long to decide it is not a flap.
  assert.equal(runs[0].from_at, NOW - 20 * DAY)
  assert.equal(runs[0].n, 20 * 48)
})

test('a re-ingested round that changed outcome stays stale until the nightly rebuild', async () => {
  const { lib, store } = setup()
  // Same `at` twice: the first round failed, the replacement (a retry that succeeded)
  // is what the raw table now holds. Rows carry the closed ingest schema's fields.
  await store.replaceExternalProbes(NOW, [{ component: 'hrt_web', ok: false, error: 'timeout', statusCode: null, latencyMs: null }])
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  await store.replaceExternalProbes(NOW, [{ component: 'hrt_web', ok: true, statusCode: 200, latencyMs: 120, error: null }])
  await store.maintainDerivedState(COMPONENTS, FLOOR)

  let runs = await store.runSegments()
  assert.equal(runs[0].ok, 0, 'ponytail ceiling: the tail starts past the replaced round')

  await store.rebuildDerivedState(FLOOR)
  runs = await store.runSegments()
  assert.equal(runs[0].ok, 1, 'the nightly raw rebuild heals the drift')
})

test('the nightly rebuild agrees with the incremental maintenance on in-window data', async () => {
  const { lib, store } = setup()
  for (let i = 0; i < 6; i++) {
    lib.addProbe({ component: 'hrt_web', at: NOW - i * 30 * MIN, ok: true, statusCode: 200 })
  }
  lib.addProbe({ component: 'hrt_api', at: NOW - 4 * HOUR, ok: false, error: 'HTTP 502' })
  lib.addProbe({ component: 'hrt_api', at: NOW - 3.5 * HOUR, ok: true })
  lib.addProbe({ component: 'hrt_api', at: NOW - 3 * HOUR, ok: false, error: 'HTTP 503' })
  lib.addProbe({ component: 'hrt_api', at: NOW - 2 * HOUR, ok: false, error: 'HTTP 503' })
  lib.addProbe({ component: 'site_cn', at: NOW - 2 * HOUR, ok: true })
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const incremental = await segments(store)

  await store.rebuildDerivedState(FLOOR)
  const fromRaw = await segments(store)

  assert.deepEqual(runsKeyed(fromRaw.runs), runsKeyed(incremental.runs))
  assert.deepEqual(fromRaw.rounds, incremental.rounds)
})

test('a lost latest_round row is refilled on the next maintenance', async () => {
  const { lib, store, d1 } = setup()
  lib.addProbe({ component: 'hrt_web', at: NOW - 30 * MIN, ok: true })
  lib.addProbe({ component: 'hrt_web', at: NOW, ok: false, error: 'down' })
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const filled = (await store.latestRounds()).find((r) => r.component === 'hrt_web')
  assert.ok(filled, 'the round was written')

  // Simulate the row going missing (a restore that predates the table). The store has no
  // delete API for latest_round — it is maintained, never hand-edited — so the test drops
  // it through the raw binding.
  await d1.exec(`DELETE FROM latest_round WHERE component = 'hrt_web'`)

  await store.maintainDerivedState(COMPONENTS, FLOOR)
  const refilled = (await store.latestRounds()).find((r) => r.component === 'hrt_web')
  assert.deepEqual(refilled, filled, 'the missing row was refilled identically')
})

test('a CN-style round — 28 nodes at one instant, mixed verdicts — survives both paths', async () => {
  // site_cn's daily sample is many probes sharing one `at`. Same-instant ok transitions
  // split the collapse into several runs that all start at that `at`; whole-row identity
  // (migration 0010) is what lets the table hold them. This is the regression for the
  // PRIMARY KEY the first nightly rebuild died on.
  //
  // ponytail ceiling: the collapse's alternating micro-runs deduplicate to their distinct
  // shapes ([fail x1] + [ok x6], not four of each), so a tied round's absorbed-failure
  // count can read lower than the raw path's. Start times, ends, and lastError are exact.
  const { lib, store } = setup()
  const at = NOW - HOUR
  for (let i = 0; i < 28; i++) {
    lib.addProbe({ component: 'site_cn', at, ok: i % 7 !== 0, error: i % 7 === 0 ? 'node timeout' : null })
  }
  await store.maintainDerivedState(COMPONENTS, FLOOR)
  await store.rebuildDerivedState(FLOOR) // must not throw SQLITE_CONSTRAINT
  const runs = (await store.runSegments()).filter((r) => r.component === 'site_cn')
  assert.deepEqual(runs.map((r) => [r.ok, r.n]).sort(), [[0, 1], [1, 6]])
  assert.equal(runs.find((r) => !r.ok).last_error, 'node timeout')
})

test('snapshot stamps: writeSnapshot preserves raw_built_at, markRawRebuilt sets it', async () => {
  const { store } = setup()
  assert.deepEqual(await store.snapshotStamps(), { builtAt: null, rawBuiltAt: null })

  await store.writeSnapshot(NOW, { hello: true })
  assert.deepEqual(await store.snapshotStamps(), { builtAt: NOW, rawBuiltAt: null },
    'a plain rebuild must not stamp the raw rebuild time')

  await store.markRawRebuilt(NOW + MIN)
  assert.deepEqual(await store.snapshotStamps(), { builtAt: NOW, rawBuiltAt: NOW + MIN })

  await store.writeSnapshot(NOW + 2 * MIN, { hello: 2 })
  assert.deepEqual(await store.snapshotStamps(), { builtAt: NOW + 2 * MIN, rawBuiltAt: NOW + MIN },
    'a later rebuild preserves the raw stamp')
})
