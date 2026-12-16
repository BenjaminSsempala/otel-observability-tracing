#!/usr/bin/env bash
# Steady traffic to the app's /add endpoint.
# Usage: ./scripts/load-test.sh [minutes] (default 14)
set -euo pipefail

URL=${URL:-http://localhost:3000}
MINUTES=${1:-14}
end=$((SECONDS + MINUTES * 60))
i=0

# about 5 requests per second, each in the background so slow responses don't lower the rate
while [ "$SECONDS" -lt "$end" ]; do
  i=$((i + 1))
  curl -s -o /dev/null --max-time 5 "$URL/add/$((i % 100))/1" &
  sleep 0.2
done
wait
