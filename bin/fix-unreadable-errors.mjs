#!/usr/bin/env node
/**
 * Rewrite the two error strings nobody could read, in the Node service's SQLite store.
 *
 * The counterpart to `worker/migrations/0002`, `0003` and `0005`. Those run against D1 and
 * rewrite the Worker's rows; the Node service keeps its own `status.sqlite` and has no
 * migration mechanism, so the rows it wrote under the old wording need this. On the live
 * deployment the D1 side is the one that mattered — the prober is a box-side shell script
 * reporting to `POST /ingest/probe` — but the Node store's rows are still readable-wrong
 * and this is how they are repaired. The code is fixed (`lib/probe.mjs`, held by
 * `test/unit.test.mjs`), so no new row can carry the old text.
 *
 *   node bin/fix-unreadable-errors.mjs            # show what would change
 *   node bin/fix-unreadable-errors.mjs --write    # apply it
 *
 * Dry-run by default, because this writes to the live history and the person running it
 * should see the count before it lands. Idempotent: matched on the exact old strings, so
 * a second run changes nothing.
 *
 * Rewritten rather than deleted, on the same reasoning as the D1 migrations: the probes
 * are real — the services genuinely did not answer at those times — and the record of
 * *when* a thing was unreachable is the point of the table. Only the sentence attached to
 * it was wrong.
 */
import { DatabaseSync } from 'node:sqlite'

import { loadConfig } from '../lib/config.mjs'

/**
 * Old string -> replacement.
 *
 * `HTTP 000` came from `HTTP ${res.status}` on a Response whose status was 0 — a request
 * that never reached an origin. `fetch failed` is the bare `TypeError` message, with the
 * real reason (ENOTFOUND, ECONNREFUSED, a TLS error) hidden on `.cause` and never
 * recorded. Both are now impossible to produce; see `lib/probe.mjs`.
 */
const REWRITES = [
  ['HTTP 000', 'no answer from the origin — it refused the connection or could not be reached'],
  ['fetch failed', 'the request failed before any response arrived (network or TLS error)'],
]

const write = process.argv.includes('--write')
const config = loadConfig()
const db = new DatabaseSync(config.dataFile)

let total = 0
for (const [from, to] of REWRITES) {
  const { n } = db.prepare('SELECT count(*) AS n FROM probes WHERE error = ?').get(from)
  process.stdout.write(`${String(n).padStart(4)}  ${from}\n`)
  total += n
  if (write && n > 0) db.prepare('UPDATE probes SET error = ? WHERE error = ?').run(to, from)
}

if (write) {
  process.stdout.write(total > 0 ? `\nrewrote ${total} row(s).\n` : '\nnothing to rewrite.\n')
} else {
  process.stdout.write(`\n${total} row(s) would change. Re-run with --write to apply.\n`)
}
db.close()
