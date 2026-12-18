#!/usr/bin/env bash
# Run an apt-backed install command again, after a pause, when it fails.
#
# The Ubuntu mirrors answer 503s and stall for minutes (CI #3246, #3324).
# Writing Acquire::Retries into apt.conf.d does not help: the runner image's
# own /etc/apt/apt.conf.d/zz-retries (Acquire::Retries 1, 15 s timeouts, so a
# stalled mirror fails over to the next in /etc/apt/apt-mirrors.txt) sorts
# after any NN-* file and wins, so task #1139's 80-karmax-retries never applied.
# The image's failover rides out one bad mirror; this rides out all of them
# being bad for a few minutes. Delays: APT_RETRY_DELAYS (seconds, default "30 90").
set -uo pipefail
read -r -a delays <<<"${APT_RETRY_DELAYS:-30 90}"
for delay in "${delays[@]}" last; do
  "$@" && exit 0
  status=$?
  [ "$delay" != last ] || exit "$status"
  echo "::warning::'$*' failed (exit $status); trying again in ${delay}s"
  sleep "$delay"
done
