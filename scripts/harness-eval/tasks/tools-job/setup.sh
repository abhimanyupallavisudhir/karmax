#!/bin/bash
# A small git world holding this task's files/ (if any).
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(realpath -m "$1"); mkdir -p "$W"
[ -d "$HERE/files" ] && cp -r "$HERE/files/." "$W/"
cd "$W" && git init -q && git add -A && git -c user.email=dev@example.com -c user.name=dev commit -q --allow-empty -m "start"
