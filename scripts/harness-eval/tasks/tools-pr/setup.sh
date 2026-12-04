#!/bin/bash
# #844's title rule as it was before f8cc9f70, as a small package with its tests.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
W=$(realpath -m "$1"); mkdir -p "$W" && cp -r "$HERE/files/." "$W/"
cd "$W" && git init -q && git add -A && git -c user.email=dev@example.com -c user.name=dev commit -qm "Derived task titles"
