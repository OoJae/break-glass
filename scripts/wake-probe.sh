#!/usr/bin/env bash
# Append one wake probe of <door url>/health to <csv>: ts_utc,http_code,ttfb_s,total_s (WAKE_CSV_HEADER).
# A door that does not answer within 30 s is recorded as http_code 000, so failures stay in the data.
set -euo pipefail
url="${1:?usage: wake-probe.sh <door url> <csv>}"
csv="${2:?usage: wake-probe.sh <door url> <csv>}"
header="ts_utc,http_code,ttfb_s,total_s"
[ -s "$csv" ] || echo "$header" > "$csv"
if [ "$(head -n 1 "$csv")" != "$header" ]; then
  echo "wake-probe: $csv does not start with $header" >&2
  exit 1
fi
ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
timing="$(curl -s -o /dev/null -m 30 -w '%{http_code},%{time_starttransfer},%{time_total}' "${url%/}/health" || true)"
echo "$ts,${timing:-000,,}" | tee -a "$csv"
