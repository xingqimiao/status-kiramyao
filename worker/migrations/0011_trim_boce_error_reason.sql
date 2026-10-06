-- 0011_trim_boce_error_reason.sql — drop the raw curl line from a CN round's failures.
--
-- A failed site_cn node's `error` used to read
--
--   该轮 28 个节点中 8 个无法连接（福建移动、福建联通…等）：curl: (7) read tcp
--   192.168.1.3:39526->104.21.79.161:443: read: connection reset by peer
--
-- The head is the fact a reader needs — how many mainland nodes could not reach the
-- site, and which carriers. The trailing curl exit code is not: a connection reset or a
-- timeout toward a Cloudflare edge is the ordinary behaviour of the mainland network
-- (the same reset this site sees from behind every colo), and printed next to a real
-- count it read as a fault in our own service.
--
-- The producer is fixed at the source (worker/status-probe.sh no longer appends the
-- reason). This rewrite is for the rows already stored, so the incidents list stops
-- showing it now rather than in thirty days, when the runs age out of the window. The
-- head is exactly the text before the first fullwidth colon, and the head itself never
-- contains one — so a split on it is safe. Same shape as the 0002/0003 error rewrites.
--
-- `probe_runs.last_error` is the derived copy the incident list actually reads; it is
-- trimmed here too so the next snapshot build is clean without waiting for the nightly
-- re-derivation, and the nightly rebuild would produce the same result from the now
-- trimmed `probes` rows either way.

UPDATE probes
   SET error = substr(error, 1, instr(error, '：') - 1)
 WHERE source = 'boce' AND ok = 0 AND instr(error, '：') > 1;

UPDATE probe_runs
   SET last_error = substr(last_error, 1, instr(last_error, '：') - 1)
 WHERE component = 'site_cn' AND ok = 0 AND instr(last_error, '：') > 1;
