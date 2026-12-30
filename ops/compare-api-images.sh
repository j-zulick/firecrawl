#!/usr/bin/env bash
# Runs a new api image and the one before it in turn on the same stack, three
# times each. Every swap back is also the test of the way back (see README, Rollback).
#
# Usage: ops/compare-api-images.sh OLD_IMAGE NEW_IMAGE   (after `docker compose up`)
# Needs COMPOSE_PROJECT_NAME, REDIS_URL and POSTGRES_PASSWORD, and jq and curl.
# SMOKE_URL is the site to crawl, as in selfhost-smoke.sh.
set -euo pipefail
OLD=$1 NEW=$2
URL=${SMOKE_URL:-https://books.toscrape.com/}
BASE=http://127.0.0.1:${PORT:-3002}
HERE=$(cd "$(dirname "$0")" && pwd)
declare -A PEAKS=([old]="" [new]="")

run() { # run old|new IMAGE
  local name=$1 image=$2 want have id log peak
  docker tag "$image" "$COMPOSE_PROJECT_NAME-api:latest"
  docker compose up -d --no-build --no-deps --wait --wait-timeout 240 api
  want=$(docker image inspect "$image" --format '{{.Id}}')
  have=$(docker inspect --format '{{.Image}}' "$(docker compose ps -q api)")
  [[ $want == "$have" ]] || { echo "FAIL  the $name image does not run"; exit 1; }
  bash "$HERE/selfhost-smoke.sh" "$BASE"
  id=$(curl -sS "$BASE/v2/crawl" -H 'Content-Type: application/json' \
    -d "{\"url\":\"$URL\",\"limit\":2,\"scrapeOptions\":{\"formats\":[\"markdown\"]}}" | jq -r .id)
  for _ in $(seq 60); do
    [[ $(curl -sS "$BASE/v2/crawl/$id" | jq -r .status) == completed ]] && break
    sleep 1
  done
  docker compose exec -T api node - "$id" < "$HERE/check-crawl-websocket.cjs"
  log=$(docker compose logs --no-color api)
  if grep -E "ERR_REQUIRE_ESM|ERR_REQUIRE_ASYNC_MODULE|ERR_PACKAGE_PATH_NOT_EXPORTED|MODULE_NOT_FOUND|Cannot find (module|package)" <<< "$log"; then
    echo "FAIL  a process of the $name image could not load a package"; exit 1
  fi
  [[ $(wc -l <<< "$log") -gt 20 ]] || { echo "FAIL  the log is empty"; exit 1; }
  [[ $(docker inspect --format '{{.RestartCount}}' "$(docker compose ps -q api)") == 0 ]] ||
    { echo "FAIL  the $name container restarted"; exit 1; }
  peak=$(docker compose exec -T api sh -c \
    'cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes')
  PEAKS[$name]+="$((peak / 1048576)) "
  echo "MEMORY $name peak $((peak / 1048576)) MiB"
}

median() { tr ' ' '\n' | grep . | sort -n | sed -n 2p; }

for _ in 1 2 3; do
  run new "$NEW"
  run old "$OLD"
done
o=$(median <<< "${PEAKS[old]}") n=$(median <<< "${PEAKS[new]}")
echo "MEMORY median: old $o MiB, new $n MiB (all: old ${PEAKS[old]}, new ${PEAKS[new]})"
((n * 100 <= o * 115)) || { echo "FAIL  the new image needs over 15% more memory"; exit 1; }
echo "COMPARE OK"
