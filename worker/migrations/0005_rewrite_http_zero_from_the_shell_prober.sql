-- 0005_rewrite_http_zero_from_the_shell_prober.sql — the same string, from a third source.
--
-- `HTTP 000` has been produced by three separate code paths, each an independent
-- implementation of the same verdict:
--
--   1. `worker/src/probe.mjs` — fixed in 02eb758, rows rewritten by 0002.
--   2. `lib/probe.mjs` (the Node service) — fixed alongside this migration.
--   3. **the shell prober** documented in `worker/ORIGIN-CONTRACT.md` section 10 — a
--      separate implementation that cannot call either function. Its verdict was
--      `if [ "$status" -lt 200 ]; then error="HTTP $status"`, and curl reports `000` for
--      a request that never connected — so `000 -lt 200` held and it wrote `HTTP 000`
--      every time a target refused the connection or failed to resolve. Fixed at the
--      same time as this migration.
--
-- 0002 and 0003 rewrote rows; they could not stop new ones, because a row can be written
-- by an implementation other than the one that was fixed. This migration rewrites what
-- the shell prober already wrote. Matched on the exact old string, so it is idempotent
-- and leaves the reworded rows from 0002 alone.
--
-- Rewritten rather than deleted, on the reasoning 0002 gives: the probes are real — these
-- targets genuinely did not answer — and `status_code IS NULL` is the proof no response
-- arrived. Only the sentence was wrong.

UPDATE probes
SET error = 'no answer from the origin — it refused the connection or could not be reached'
WHERE error = 'HTTP 000';

UPDATE probes
SET error = 'the request failed before any response arrived (network or TLS error)'
WHERE error = 'fetch failed';
