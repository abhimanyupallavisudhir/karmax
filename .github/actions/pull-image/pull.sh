#!/usr/bin/env bash
# Pull one image of .github/ci-images/Dockerfile by its digest from the first registry
# that serves it, and print the reference pulled ("ref=…", also to
# $GITHUB_OUTPUT when set).
#
#   pull.sh <name:tag>        e.g. pull.sh postgres:16
#
# REGISTRIES  the registries to try, in order, one repository prefix per line
#             (e.g. public.ecr.aws/docker/library); <name>@<digest> follows it.
# GHCR_TOKEN  a token that may read ghcr.io packages (GITHUB_TOKEN); ghcr.io
#             is tried with it, through a throwaway Docker configuration so
#             nothing later in the job can read it. Without it, anonymously.
# PULL_RETRY_DELAYS  seconds to wait before going through the list again when
#             every registry failed (default "10 30": three rounds in all).
# PULL_TIMEOUT  seconds one pull may take (default 300): a stalled registry
#             costs that, then the next one is tried.
# CI_IMAGES   the pinned list (default .github/ci-images/Dockerfile).
#
# Why a list: a registry that refuses us fails no job any more. Docker Hub
# answered GitHub's shared runner IPs with 429s (2026-12-16, task #1482), ECR
# Public with "Data limit exceeded" (2026-12-30, task #1880); either alone
# failed every shard it reached. The digest makes every registry's copy the
# same bytes, which docker verifies as it pulls.
set -uo pipefail

name=${1:?usage: pull.sh <name:tag>}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
images=${CI_IMAGES:-$here/../../ci-images/Dockerfile}
pinned=$(awk -v want="$name@sha256:" 'toupper($1) == "FROM" && index($2, want) == 1 { print $2; exit }' "$images")
case "$pinned" in
  "$name"@sha256:*) ;;
  *) echo "::error::$name is not pinned by digest in $images" >&2; exit 2 ;;
esac
digest=${pinned#*@}
repository=${name%%:*}
mapfile -t registries < <(printf '%s\n' "${REGISTRIES:-}" | sed -e 's/[[:space:]]//g' -e '/^$/d' | tr '[:upper:]' '[:lower:]')
[ "${#registries[@]}" -gt 0 ] || { echo '::error::REGISTRIES names no registry' >&2; exit 2; }
read -r -a delays <<<"${PULL_RETRY_DELAYS:-10 30}"

# One pull from one registry, its output kept for the warning.
pull() {
  local ref=$1 config status
  if [ -n "${GHCR_TOKEN:-}" ] && [ "${ref%%/*}" = ghcr.io ]; then
    config=$(mktemp -d)
    printf '%s' "$GHCR_TOKEN" | DOCKER_CONFIG=$config timeout 60 docker login ghcr.io -u token --password-stdin >/dev/null 2>&1 \
      && DOCKER_CONFIG=$config timeout "${PULL_TIMEOUT:-300}" docker pull -q "$ref" 2>&1
    status=$?
    rm -rf "$config"
    return "$status"
  fi
  timeout "${PULL_TIMEOUT:-300}" docker pull -q "$ref" 2>&1
}

failures=()
# Each registry's refusal, "host: reason; …".
joined() { local all; all=$(printf '%s; ' "${failures[@]}"); printf '%s' "${all%; }"; }
for delay in "${delays[@]}" last; do
  for registry in "${registries[@]}"; do
    ref="${registry%/}/$repository@$digest"
    started=$SECONDS
    if output=$(pull "$ref"); then
      echo "ref=$ref"
      [ -z "${GITHUB_OUTPUT:-}" ] || echo "ref=$ref" >> "$GITHUB_OUTPUT"
      note="$name pulled from ${registry%%/*} in $((SECONDS - started)) s"
      [ "${#failures[@]}" -eq 0 ] || note="$note, after $(joined)"
      echo "$note" >&2
      [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$note" >> "$GITHUB_STEP_SUMMARY"
      exit 0
    fi
    reason=$(printf '%s' "$output" | tail -n 1)
    failures+=("${registry%%/*}: ${reason:-timed out after ${PULL_TIMEOUT:-300} s}")
    echo "::warning title=Image pull::$ref: ${reason:-timed out}" >&2
  done
  [ "$delay" != last ] || break
  echo "every registry refused $name; going through them again in ${delay}s" >&2
  sleep "$delay"
done
echo "::error title=Image pull::no registry served $name@$digest: $(joined)" >&2
exit 1
