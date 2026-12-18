#!/usr/bin/env bash
# The Files round trip on a throwaway server (scripts/files-roundtrip/README.md):
#
#   scripts/files-roundtrip/run.sh <branch|master> <sha> [client options…]
#
# Installs <sha>'s hosted stack fresh (stack.sh), fetches the pinned restic
# (src/world/restic-release.json, checked against its digests), samples the
# app container's memory every 0.5 s, and runs roundtrip.ts against
# https://roundtrip.invalid. Results go to $RT_ROOT/results/<name>-<sha12>/:
# steps.json, numbers.json, log.txt, restic-check-*.txt, restic-version.txt,
# app-env.txt, stack-up.txt, rss.tsv, app-log.txt (all .txt/.json/.tsv: the
# repository ignores *.log, so results stay committable).
# Needs RT_S3_ENDPOINT, RT_S3_BUCKET and $RT_ROOT/secrets/s3_* (stack.sh).
set -euo pipefail
HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
ROOT=${RT_ROOT:-/opt/rt}
name=${1:?branch or master}; sha=${2:?sha}; shift 2
NODE_IMAGE=node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
OUT=$ROOT/results/${RT_LABEL:-$name}-${sha:0:12}   # RT_LABEL: another results folder (e.g. timing-master)
rm -rf "$OUT"; mkdir -p "$OUT"

# The pinned restic, as worlds check it.
version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$REPO/src/world/restic-release.json")
archive_sum=$(grep -A3 '"linux-amd64"' "$REPO/src/world/restic-release.json" | sed -n 's/.*"archive": *"\([0-9a-f]*\)".*/\1/p')
binary_sum=$(grep -A3 '"linux-amd64"' "$REPO/src/world/restic-release.json" | sed -n 's/.*"binary": *"\([0-9a-f]*\)".*/\1/p')
RESTIC=$ROOT/restic-$version
if ! echo "$binary_sum  $RESTIC" | sha256sum -c --quiet 2>/dev/null; then
  curl -fsSL -o "$RESTIC.bz2" "https://github.com/restic/restic/releases/download/v$version/restic_${version}_linux_amd64.bz2"
  echo "$archive_sum  $RESTIC.bz2" | sha256sum -c --quiet
  bunzip2 -f "$RESTIC.bz2"; chmod 755 "$RESTIC"
  echo "$binary_sum  $RESTIC" | sha256sum -c --quiet
fi
"$RESTIC" version | tee "$OUT/restic-version.txt"

RT_INSTANCE=roundtrip-$name "$HERE/stack.sh" up "$sha" 2>&1 | tee "$OUT/stack-up.txt"
export COMPOSE_PROJECT_NAME=karmax-rt
app=$(docker ps -q --filter label=com.docker.compose.project=karmax-rt --filter label=com.docker.compose.service=app | head -n1)
docker exec "$app" sh -c 'echo "revision $(cat /app/.revision 2>/dev/null || true)"; env | grep -E "^KARMAX_(INSTANCE|OBJECT_STORE|S3_BUCKET|RESTIC_NATIVE)=" || true' | tee "$OUT/app-env.txt"

# Memory of the app container: epoch ms, cgroup anon bytes, sum of its processes' VmRSS bytes.
cg=/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' "$app").scope
( while :; do
    anon=$(awk '$1 == "anon" { print $2 }' "$cg/memory.stat" 2>/dev/null || echo 0)
    rss=0; for pid in $(cat "$cg/cgroup.procs" 2>/dev/null); do kb=$(awk '/^VmRSS:/ { print $2 }' "/proc/$pid/status" 2>/dev/null || echo 0); rss=$((rss + ${kb:-0} * 1024)); done
    echo "$(date +%s%3N) $anon $rss"; sleep 0.5
  done ) > "$OUT/rss.tsv" & sampler=$!
trap 'kill $sampler 2>/dev/null || true' EXIT

# restic's --cacert replaces the system roots: give it both (reads are redirected to R2).
cat /etc/ssl/certs/ca-certificates.crt "$ROOT/ca/ca.crt" > "$ROOT/ca/bundle.crt"
set +e
docker run --rm --network host --add-host roundtrip.invalid:127.0.0.1 \
  -e NODE_EXTRA_CA_CERTS=/rt/ca/ca.crt -e RT_CA=/rt/ca/bundle.crt \
  -v "$HERE:/rt-scripts:ro" -v "$ROOT/ca/ca.crt:/rt/ca/ca.crt:ro" -v "$ROOT/ca/bundle.crt:/rt/ca/bundle.crt:ro" -v "$RESTIC:/rt/restic:ro" -v "$ROOT/secrets:/rt/secrets:ro" -v "$OUT:/out" \
  "$NODE_IMAGE" node --experimental-strip-types --no-warnings /rt-scripts/roundtrip.ts --url https://roundtrip.invalid --out /out --mode "$name" \
  --restic /rt/restic --rss /out/rss.tsv --s3 "$RT_S3_ENDPOINT,$RT_S3_BUCKET,/rt/secrets/s3_access_key_id,/rt/secrets/s3_secret_access_key" "$@"
status=$?
set -e
docker logs "$app" > "$OUT/app-log.txt" 2>&1 || true
echo "round trip $name at $sha: client exit $status; results in $OUT"
exit "$status"
