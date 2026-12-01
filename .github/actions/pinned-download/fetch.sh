#!/usr/bin/env bash
# fetch.sh URL SHA256 DEST: download URL to DEST and check its SHA-256, retrying
# with exponential backoff for about five minutes. github.com's release edge
# has served a cached error for a bare asset path while the same path with a
# query string got its redirect (2026-11-09), so every retry asks with a fresh
# query string. A checksum mismatch is retried too (a truncated body), never
# accepted.
set -euo pipefail
url=$1 sha256=$2 dest=$3
attempts=${FETCH_ATTEMPTS:-8}
delay=${FETCH_FIRST_DELAY:-2}
tmp="$dest.part"
for attempt in $(seq 1 "$attempts"); do
  target=$url
  if [ "$attempt" -gt 1 ]; then
    case "$url" in *\?*) target="$url&attempt=$attempt" ;; *) target="$url?attempt=$attempt" ;; esac
  fi
  if curl -fsSL --connect-timeout 20 --max-time 300 -o "$tmp" "$target"; then
    if echo "$sha256  $tmp" | sha256sum -c --quiet - 2>/dev/null; then
      mv "$tmp" "$dest"
      exit 0
    fi
    echo "fetch.sh: $url: checksum mismatch (attempt $attempt/$attempts)" >&2
  else
    echo "fetch.sh: $url: download failed (attempt $attempt/$attempts)" >&2
  fi
  rm -f "$tmp"
  if [ "$attempt" -lt "$attempts" ]; then
    sleep "$delay"
    delay=$(( delay * 2 > 60 ? 60 : delay * 2 ))
  fi
done
echo "fetch.sh: $url: gave up after $attempts attempts" >&2
exit 1
