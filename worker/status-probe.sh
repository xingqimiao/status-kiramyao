#!/usr/bin/env bash
#
# The external prober, as it runs on the out-of-zone host.
#
# THIS FILE IS THE SOURCE OF TRUTH. `worker/ORIGIN-CONTRACT.md` section 10 documents the
# same contract in a shorter form, but the copy that actually runs -- and the one that
# grew the boce half -- is this one. It was fetched from the host, because a fix written
# only into the doc had no way to reach the machine: `HTTP 000` kept reappearing after
# two repo-side fixes and two D1 rewrites for exactly that reason.
#
# Deploy (on the prober host, as root):
#
#   install -m 755 status-probe.sh /usr/local/bin/status-probe.sh
#   systemctl restart status-probe.timer      # or: systemctl start status-probe.service
#
# Secrets it reads, neither in this repo: /etc/status-probe.token (the ingest bearer) and
# /etc/boce.key. The CN sample's once-a-day state lives in /var/lib/status-probe/.
#
set -euo pipefail

STATUS="https://status.kiramyao.com"
TOKEN="$(tr -d '[:space:]' < /etc/status-probe.token 2>/dev/null || true)"
[ -n "$TOKEN" ] || { echo "status-probe: cannot read /etc/status-probe.token" >&2; exit 1; }
UA="KiraStatus/1.0 (+https://status.kiramyao.com)"

targets=(
  "site_overseas|https://kiramyao.com/.well-known/status-probe.txt"
  "hrt_web|https://hrt.kiramyao.com/.well-known/status-probe.txt"
  "hrt_api|https://api.kiramyao.com/hrt/health"
  "hrt_mcp|https://api.kiramyao.com/hrt/mcp/health"
  "comments_api|https://api.kiramyao.com/comments/health"
)

# The three app endpoints must echo the nonce; the two static ones cannot (section 4).
needs_echo() { case "$1" in hrt_api|hrt_mcp|comments_api) return 0;; *) return 1;; esac; }
json_esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
header_value() { grep -i "^$2:" "$1" | head -n1 | tr -d '\r' | sed 's/^[^:]*:[[:space:]]*//' || true; }

rows="" ; first=1
for entry in "${targets[@]}"; do
  component="${entry%%|*}" ; url="${entry#*|}"
  nonce="$(openssl rand -hex 16)"
  headers="$(mktemp)" ; body="$(mktemp)"

  status=000 ; elapsed=0
  read -r status elapsed < <(curl -sS --max-time 6 -o "$body" -D "$headers" \
    -w '%{http_code} %{time_total}' \
    -H "User-Agent: $UA" -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
    "${url}?nonce=${nonce}") || true

  cache_control="$(header_value "$headers" cache-control)"
  cf_cache="$(header_value "$headers" cf-cache-status)"
  age="$(header_value "$headers" age)"
  x_nonce="$(header_value "$headers" x-probe-nonce)"

  status_code=null
  [ "$status" != "000" ] && status_code="$status"

  ok=true ; error=""
  # 000 is curl telling us the request never reached an origin -- a refused
  # connection, a DNS failure, a handshake that did not finish. It is not an HTTP
  # status, and HTTP 000 is the same string whatever the cause. Name what happened.
  if [ "$status" = "000" ]; then
    error="no answer from the origin — it refused the connection or could not be reached"
  elif [ "$status" -lt 200 ] || [ "$status" -ge 400 ]; then
    error="HTTP $status"
  elif printf '%s' "$cf_cache" | grep -Eqi '^(HIT|STALE|UPDATING)$'; then
    error="cached copy answered (cf-cache-status: $cf_cache)"
  elif [ -n "$age" ] && [ "$age" -gt 0 ] 2>/dev/null; then
    error="cached copy answered (Age: ${age}s)"
  elif ! printf '%s' "$cache_control" | grep -Eqi '(^|[[:space:],])no-store([[:space:],]|$)|(^|[[:space:],])max-age[[:space:]]*=[[:space:]]*0([[:space:],]|$)'; then
    error="origin did not declare a non-reusable response (Cache-Control: ${cache_control:-absent})"
  elif needs_echo "$component" && [ "$x_nonce" != "$nonce" ] && ! grep -qF "$nonce" "$body"; then
    error="nonce not echoed: the response was not generated for this request"
  fi
  [ -n "$error" ] && ok=false
  error="${error:0:200}"
  rm -f "$headers" "$body"

  error_json=null
  [ -n "$error" ] && error_json="\"$(json_esc "$error")\""
  latency_ms="$(awk -v t="$elapsed" 'BEGIN { printf "%.1f", t*1000 }')"

  [ "$first" -eq 1 ] || rows="$rows,"
  first=0
  rows="$rows{\"component\":\"$component\",\"ok\":$ok,\"status_code\":$status_code,\"latency_ms\":$latency_ms,\"error\":$error_json}"
done

# ---------------------------------------------------------------------------
# The daily mainland-China sample (boce).
#
# Why this host: the Worker's cron cannot run it -- the boce adapter is two calls with
# an asynchronous poll up to ~2 minutes, while a Cron invocation is CPU-metered and
# short-lived -- and this host already holds the closed-schema ingest token and speaks
# POST /ingest/probe. The boce key stays here, root-only.
#
# One sample per Beijing day, appended to the SAME POST as the five inbound rows and
# never posted as a round of its own: the Worker replaces every source='external' row
# at the reporting timestamp, so a second POST inside the same ten-minute bucket would
# erase the first.
#
# The verdict is the one pinned in lib/probe.mjs (recordBoceRows) and deploy/BOCE.md:
# a node reached the site only when error_code == 0 AND http_code > 0, and a node that
# only says "not found node" is skipped rather than billed as a failure.
BOCE_KEY_FILE=/etc/boce.key
BOCE_STATE_DIR=/var/lib/status-probe
BOCE_STATE_FILE=/var/lib/status-probe/last-boce-day
BOCE_ROWS_FILE=/var/lib/status-probe/last-boce-rows.json
BOCE_BUCKET_FILE=/var/lib/status-probe/last-boce-bucket
# The Worker buckets a round to its own clock rounded down to PROBE_INTERVAL_MINUTES
# (wrangler.toml, 10). Mirroring that here is what lets a second run inside the same
# bucket re-append the CN rows instead of replacing them with an overseas-only round.
# ponytail: the 600 is a copy of that config; a changed cadence needs both edited.
BOCE_BUCKET=$(( $(date +%s) / 600 * 600 ))
BOCE_API=https://api.boce.com/v3
BOCE_TARGET=https://kiramyao.com/
# The verified live node set, mirroring BOCE_AUTO_NODES in lib/probe.mjs. 1 波点 per node
# per check: this constant is the monthly bill (~28/day, about 1.7 CNY/month).
BOCE_NODES="6,7,8,12,13,14,19,24,30,20,25,26,31,32,36,42,48,37,38,43,49,54,55,60,61,62,66,67"

boce_json=""

boce_round() {
  [ -r "$BOCE_KEY_FILE" ] || { echo "status-probe: no $BOCE_KEY_FILE, CN sample skipped" >&2; return 0; }
  local today
  today="$(TZ=Asia/Shanghai date +%F)"
  if [ "$(cat "$BOCE_STATE_FILE" 2>/dev/null || true)" = "$today" ]; then return 0; fi

  local key enc create id
  key="$(tr -d '[:space:]' < "$BOCE_KEY_FILE")"
  enc="$(jq -rn --arg v "$BOCE_TARGET" '$v|@uri')"
  create="$(curl -sS --max-time 20 "$BOCE_API/task/create/curl?key=$key&node_ids=$BOCE_NODES&host=$enc" 2>/dev/null || true)"
  id="$(printf '%s' "$create" | jq -r '.data.id // empty' 2>/dev/null || true)"
  if [ -z "$id" ]; then
    echo "status-probe: boce create failed: $(printf '%.200s' "$create")" >&2
    return 0
  fi

  local resp="" deadline=$(( $(date +%s) + 60 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    resp="$(curl -sS --max-time 20 "$BOCE_API/task/curl/$id?key=$key" 2>/dev/null || true)"
    if [ "$(printf '%s' "$resp" | jq -r '.done // false' 2>/dev/null || echo false)" = "true" ]; then break; fi
    resp=""
    sleep 5
  done
  if [ -z "$resp" ]; then
    echo "status-probe: boce task $id unfinished after 60s, CN sample skipped" >&2
    return 0
  fi

  local arr
  arr="$(printf '%s' "$resp" | jq -c '
    def curl_reason:
      [ (.report_source // "") | scan("curl: \\([0-9]+\\)[^\\n]*")
        | select(test("Error reading ca cert file|mbedTLS"; "i") | not) ] as $lines
      | if ($lines | length) > 0 then ($lines[0] | gsub("\\s+"; " ") | .[0:160])
        elif ((.report_source // "") | test("curl: \\([0-9]+\\)")) then "该节点无法读取自身的 CA 证书集，未能完成连接检查"
        else null end;
    def row_error:
      if ((.error // "") | length) > 0 then .error
      else ((curl_reason) // ("node error " + ((.error_code // 1) | tostring)))
      end;
    [ (.list // [])[] | select(((.error // "") | contains("not found node")) | not) ]
    | map(. + {node_ok: (((.error_code // 1) == 0) and ((.http_code // 0) > 0))}) as $b
    | ($b | length) as $total
    | ([$b[] | select(.node_ok | not)] | length) as $failed
    | ([$b[] | select(.node_ok | not) | (.node_name // ("#" + (.node_id | tostring)))] | .[0:4]) as $names
    | (if ($names | length) > 0 then "（" + ($names | join("、")) + (if $failed > ($names | length) then " 等" else "" end) + "）" else "" end) as $who
    | "该轮 \($total) 个节点中 \($failed) 个无法连接\($who)" as $head
    | [ $b[] as $row
        | {
            component: "site_cn",
            ok: $row.node_ok,
            status_code: (if (($row.http_code // 0) > 0) then $row.http_code else null end),
            latency_ms: (try ($row.time_total | tonumber * 1000) catch null),
            error: (if $row.node_ok then null
                    else (($head + "：" + ($row | row_error)) | .[0:200]) end)
          } ]
  ' 2>/dev/null || true)"
  arr="$(printf '%s' "$arr" | sed 's/^\[//; s/\]$//')"
  if [ -z "$arr" ]; then
    echo "status-probe: boce round produced no rows, CN sample skipped" >&2
    return 0
  fi
  boce_json="$arr"
  mkdir -p "$BOCE_STATE_DIR"
  printf '%s' "$boce_json" > "$BOCE_ROWS_FILE"
  printf '%s' "$BOCE_BUCKET" > "$BOCE_BUCKET_FILE"
  printf '%s' "$today" > "$BOCE_STATE_FILE"
  echo "status-probe: CN sample appended ($(printf '%s' "$boce_json" | grep -o 'component' | wc -l) nodes)"
}

boce_round
# A retry inside the bucket the sample was taken in must keep the CN rows: the Worker
# replaces every external row at that timestamp, so an overseas-only retry would erase
# a sample that was already paid for.
if [ -z "$boce_json" ] && [ -r "$BOCE_ROWS_FILE" ] \
   && [ "$(cat "$BOCE_BUCKET_FILE" 2>/dev/null || true)" = "$BOCE_BUCKET" ]; then
  boce_json="$(cat "$BOCE_ROWS_FILE")"
fi
if [ -n "$boce_json" ]; then
  rows="$rows,$boce_json"
fi

curl -sS -X POST "$STATUS/ingest/probe" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data "[$rows]"
