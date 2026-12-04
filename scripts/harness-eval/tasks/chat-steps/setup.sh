#!/bin/bash
# karmax as it ran when #1116's error appeared (050b5ced, the revision in the error; the fix is 4caffde0).
set -e
REPO=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
W=$(realpath -m "$1"); mkdir -p "$W" && cd "$REPO" && git archive 050b5ced | tar -x -C "$W"
cd "$W" && ln -s "${MODEL_EVAL_DEPS:-/opt/kdeps/node_modules}" node_modules && git init -q && git add -A && git -c user.email=dev@example.com -c user.name=dev commit -qm "karmax"
