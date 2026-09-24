/**
 * Test helpers. The Worker's storage interface is D1; these wrap node:sqlite with the
 * subset of the D1 prepared-statement API the Worker uses, so the port can be exercised
 * for real without a network or a wrangler install.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Every migration, in filename order — not just 0001.
 *
 * This read `0001_init.sql` alone, which was fine while it was the only file. 0004 adds
 * a column to `events`, so a database built from 0001 alone is missing it and the store's
 * INSERT fails with "table events has no column named component" — a failure that looks
 * like a bug in the code under test rather than in the fixture. Reading the directory
 * keeps this in step with `wrangler d1 migrations apply` by construction.
 */
const MIGRATIONS_DIR = resolve(import.meta.dirname, '..', 'migrations')
const MIGRATIONS = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((f) => readFileSync(resolve(MIGRATIONS_DIR, f), 'utf8'))

/** An in-memory database with every D1 migration applied (no WAL, no AUTOINCREMENT). */
export function openMigratedDb() {
  const db = new DatabaseSync(':memory:')
  for (const sql of MIGRATIONS) db.exec(sql)
  return db
}

const result = (results) => ({ results, success: true, meta: {} })

function bound(stmt, args) {
  return {
    all: async () => result(stmt.all(...args)),
    first: async () => stmt.all(...args)[0] ?? null,
    run: async () => { stmt.run(...args); return result([]) },
  }
}

/** The D1 binding surface createD1Store uses: prepare().bind()/.all()/.first()/.run(), batch, exec. */
export function fakeD1(db) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql)
      return {
        bind: (...args) => bound(stmt, args),
        all: async () => result(stmt.all()),
        first: async () => stmt.all()[0] ?? null,
        run: async () => { stmt.run(); return result([]) },
      }
    },
    async batch(stmts) {
      return Promise.all(stmts.map((s) => s.run()))
    },
    async exec(sql) {
      db.exec(sql)
    },
  }
}
