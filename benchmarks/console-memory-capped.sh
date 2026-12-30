#!/usr/bin/env bash
# The "Aw, Snap!" of task #1878, for real: benchmarks/console-memory.cjs in
# Playwright's image under a memory cap (no swap), so the kernel OOM-kills the
# tab's renderer as a phone's memory pressure would. One JSON line per run:
# the run's own line plus the cap, the container's cgroup memory.peak and its
# OOM kills. Caps were placed between each build's peak (RSS double-counts
# shared pages: read memory.peak, not the run's renderer figure).
#   PHOTOS=/dir/of/photos benchmarks/console-memory-capped.sh > capped.jsonl
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd)
PHOTOS=${PHOTOS:?a folder holding 12mp-3mb.jpg and 12.5mp-6.5mb.jpg}
IMAGE=${IMAGE:-mcr.microsoft.com/playwright:v1.63.0-noble}
run() {
  local mem=$1; shift
  docker run --rm --memory="$mem" --memory-swap="$mem" -v "$REPO:$REPO:ro" -v "$PHOTOS:/photos:ro" -w "$REPO" \
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' "$IMAGE" bash -c '
    out=$(node benchmarks/console-memory.cjs "$@" 2>/dev/null | tail -1)
    [ -z "$out" ] && out="{\"error\":\"harness died\"}"
    kills=$(grep "^oom_kill " /sys/fs/cgroup/memory.events | cut -d" " -f2)
    peak=$(( $(cat /sys/fs/cgroup/memory.peak) / 1048576 ))
    node -e "const r = JSON.parse(process.argv[1]); console.log(JSON.stringify({ cap: process.argv[2], cgroupPeakMiB: +process.argv[3], oomKills: +process.argv[4], ...r }))" "$out" "'"$mem"'" "$peak" "$kills"
  ' _ "$@" 2>/dev/null
}
P="--conversationPhotos /photos/12mp-3mb.jpg,/photos/12.5mp-6.5mb.jpg"
for _ in 1 2 3; do
  for build in before after; do
    run 480m --flow photo --profile phone --build "$build" --photo /photos/12mp-3mb.jpg $P
    run 850m --flow shot --profile laptop --build "$build" --selection long $P
  done
done
for build in before after; do
  run 4g --flow photo --profile phone --build "$build" --photo /photos/12mp-3mb.jpg $P
  run 4g --flow shot --profile laptop --build "$build" --selection long $P
done
