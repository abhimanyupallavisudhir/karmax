#!/bin/bash
# karmax as it was before #1101's fix (95d88fdb), plus the evidence from #1099.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
W=$(realpath -m "$1"); mkdir -p "$W" && cd "$REPO" && git archive 95d88fdb^ | tar -x -C "$W"
cp -r "$HERE/evidence" "$W/evidence"
cd "$W" && ln -s "${MODEL_EVAL_DEPS:-/opt/kdeps/node_modules}" node_modules && git init -q && git add -A && git -c user.email=dev@example.com -c user.name=dev commit -qm "karmax"
