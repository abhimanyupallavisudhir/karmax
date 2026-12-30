#!/usr/bin/env bash
# Runs benchmarks/console-memory.cjs for both builds (before: BASE_REVISION,
# default origin/master; after: the working tree) over the photo and
# screenshot cases of task #1878, REPEAT times each, one JSON line per run.
#   PHOTOS=/dir/of/photos benchmarks/console-memory.sh > results.jsonl
# PHOTOS must hold 12mp-3mb.jpg, 12.5mp-6.5mb.jpg, 50mp-25mb.jpg,
# 108mp-24mb.jpg and iphone.heic (camera photos; the report names their sources).
set -u
cd "$(dirname "$0")/.."
PHOTOS=${PHOTOS:?a folder of photos}
REPEAT=${REPEAT:-2}
run() { for _ in $(seq "$REPEAT"); do timeout 600 node benchmarks/console-memory.cjs --conversationPhotos "$PHOTOS/12mp-3mb.jpg,$PHOTOS/12.5mp-6.5mb.jpg" "$@" || echo "{\"failed\":\"$*\"}"; done; }
for build in before after; do
  run --flow photo --profile phone --build "$build"
  for photo in 12mp-3mb.jpg 12.5mp-6.5mb.jpg 50mp-25mb.jpg 108mp-24mb.jpg iphone.heic; do
    run --flow photo --profile phone --build "$build" --photo "$PHOTOS/$photo"
  done
  run --flow photo --profile phone --build "$build" --photo "$PHOTOS/12mp-3mb.jpg,$PHOTOS/12.5mp-6.5mb.jpg,$PHOTOS/50mp-25mb.jpg"
  for profile in laptop phone; do
    for selection in table mixed long all; do
      run --flow shot --profile "$profile" --build "$build" --selection "$selection"
    done
  done
done
