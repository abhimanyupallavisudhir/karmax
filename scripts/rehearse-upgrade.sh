#!/usr/bin/env bash
# Rehearses a release upgrade on a production-shaped turnkey stack:
#
#   scripts/rehearse-upgrade.sh [--from REV] [--to REV] [--work DIR] [--keep]
#                               [--no-runner] [--before-update CMD]
#                               [--drain MINUTES [--drain-turn SECONDS]]
#                               [--by update|up]
#
# FROM (default origin/master, the deployed revision) is installed from a
# scratch clone with its own `deploy/karmax up`, seeded with production-shaped
# data through its HTTP API (scripts/rehearsal/client.ts) and backed up with its
# `deploy/karmax backup`. It is then upgraded to TO (default HEAD) the way the
# Deploy workflow upgrades production: TO's own `deploy/karmax update <sha>`,
# through TO's update-runner.sh when it has one (--no-runner skips the runner,
# as deploy.yml did before it, to tell the runner's failures from the
# release's; --before-update runs an operator's workaround in the install
# first). Everything is verified through TO's API; then the pre-update
# backup is restored onto a fresh TO stack and verified again. Timings are
# printed, with the seconds PostgreSQL was out of reach during the update (an
# update that recreates it, e.g. for a new server setting); any failure exits
# non-zero.
#
# With --drain, an agent turn runs through the update (it answers after
# --drain-turn seconds, default 150), with KARMAX_DEPLOY_DRAIN_MINUTES set to
# MINUTES (0: the switch off, as before the drain; wiki planned/deploy-drain).
# The rehearsal then checks that the turn finished where it started (or, with
# 0, that the update ended it and it resumed), and reports what the edge
# answered meanwhile (a request loop through Caddy), the peak memory of the
# stack's containers and the peak of PostgreSQL connections.
#
# --by up replaces the app without a release, as an operator's edit does
# (2026-12-18: KARMAX_DERIVER=on and `karmax up` restarted 5 turns): step d
# edits .turnkey.env and runs FROM's own `deploy/karmax up` instead of the
# update. Use it with --from and --to the same revision, the one under test
# (FROM's script is the one that runs).
#
# Nothing reaches production or spends credit: the stack is its own Compose
# project, agents are the mock, worlds come from a local E2B stand-in
# (scripts/rehearsal/fake-e2b.ts) and the card is the vault-card rail. Needs
# Linux, Docker with Compose v2, openssl and ~10 GB of disk. The wiki page
# ops/release-and-deploy ("Rehearsing an upgrade") lists the traps.
set -euo pipefail

HARNESS=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REHEARSAL=$HARNESS/rehearsal
SOURCE_REPO=$(git -C "$HARNESS" rev-parse --show-toplevel)
FROM=origin/master
TO=HEAD
WORK=''
KEEP=0
RUNNER=1
BEFORE_UPDATE=''
DRAIN=''
DRAIN_TURN=150
BY=update
# Reserved (RFC 2606): it never resolves, and Caddy treats it as a public name
# whose certificate it manages from storage, as tavya.io's. Caddy never gets a
# certificate for a .localhost name here: the Caddyfile's on-demand catch-all
# makes it ask the app, which allows only preview hosts.
DOMAIN=rehearse.invalid
# A project of its own, so the rehearsal never touches an installation's
# `karmax` containers or volumes on the same host. deploy/karmax runs every
# Compose command without -p, so it honours this.
export COMPOSE_PROJECT_NAME=karmax-rehearse
SANDBOX_IMAGE=karmax-rehearsal-sandbox
SANDBOX_NETWORK=karmax-rehearsal-sandboxes
FAKE_E2B=karmax-rehearsal-e2b
# The client and the E2B stand-in are TypeScript run by Node's type stripping,
# in containers: nothing on the host but Docker, and outside the process tree a
# sandbox's memory guard may kill.
NODE_IMAGE=node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
E2B_API_PORT=${REHEARSAL_E2B_PORT:-13000}
E2B_ENVD_PORT=$((E2B_API_PORT + 1))

usage() { awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --from) FROM=$2; shift 2 ;;
    --to) TO=$2; shift 2 ;;
    --work) WORK=$2; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --no-runner) RUNNER=0; shift ;;
    --before-update) BEFORE_UPDATE=$2; shift 2 ;;
    --drain) DRAIN=$2; shift 2 ;;
    --drain-turn) DRAIN_TURN=$2; shift 2 ;;
    --by) BY=$2; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; echo "rehearse: unknown argument: $1" >&2; exit 2 ;;
  esac
done

die() { echo "rehearse: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

FROM_SHA=$(git -C "$SOURCE_REPO" rev-parse --verify "$FROM^{commit}") || die "unknown --from revision: $FROM"
TO_SHA=$(git -C "$SOURCE_REPO" rev-parse --verify "$TO^{commit}") || die "unknown --to revision: $TO"
[ "$FROM_SHA" != "$TO_SHA" ] || [ "$BY" = up ] || die "--from and --to are the same commit ($FROM_SHA)"
WORK=${WORK:-${TMPDIR:-/tmp}/karmax-rehearsal-$(date -u +%Y%m%dT%H%M%SZ)}
mkdir -p "$WORK/logs"
WORK=$(CDPATH='' cd -- "$WORK" && pwd)
[ -z "$(ls -A "$WORK" | grep -v '^logs$' || true)" ] || die "--work $WORK is not empty"
LOGS=$WORK/logs
STATE=$WORK/state.json

# ---------------------------------------------------------------- bookkeeping
declare -a RESULTS=() TIMINGS=()
FAILED=0
record() { RESULTS+=("$(printf '%-4s %s' "$1" "$2")"); [ "$1" != FAIL ] || FAILED=1; }
timing() { TIMINGS+=("$(printf '%-44s %5ss' "$1" "$2")"); }

# step NAME LOG COMMAND... runs COMMAND with its output on screen and in
# $LOGS/LOG, and records its duration and outcome.
step() {
  local name=$1 log=$2 started status; shift 2
  say "$name"
  started=$(date +%s)
  set +e
  "$@" 2>&1 | tee "$LOGS/$log"
  status=${PIPESTATUS[0]}
  set -e
  timing "$name" $(( $(date +%s) - started ))
  if [ "$status" -eq 0 ]; then record ok "$name"; else record FAIL "$name (exit $status; $LOGS/$log)"; fi
  return "$status"
}

summary() {
  say 'Rehearsal summary'
  echo "from  $FROM ($FROM_SHA)"
  echo "to    $TO ($TO_SHA)"
  echo "work  $WORK"
  echo; echo 'Timings:'; printf '  %s\n' "${TIMINGS[@]}"
  echo; echo 'Results:'; printf '  %s\n' "${RESULTS[@]}"
  if [ -f "$STATE" ]; then
    docker run --rm -v "$STATE:/state.json:ro" "$NODE_IMAGE" node -e \
      'for (const gap of JSON.parse(require("fs").readFileSync("/state.json", "utf8")).gaps ?? []) console.log(`  GAP  ${gap}`)'
  fi
  echo
  if [ "$FAILED" -eq 0 ]; then echo 'REHEARSAL PASSED'; else echo 'REHEARSAL FAILED'; fi
}
abort() { summary; exit 1; }

# ---------------------------------------------------------------- stack helpers
# The certificate an installation already holds for its domain, as tavya.io's
# does: Caddy loads it from storage at start instead of asking an ACME CA, so
# HTTPS through the edge works and nothing leaves this host. The project's
# caddy_data volume is created with Compose's labels before `up` uses it.
seed_edge_certificate() {
  local volume="${COMPOSE_PROJECT_NAME}_caddy_data" seed name dir
  docker volume inspect "$volume" >/dev/null 2>&1 || docker volume create \
    --label "com.docker.compose.project=$COMPOSE_PROJECT_NAME" --label com.docker.compose.volume=caddy_data \
    --label com.docker.compose.version="$(docker compose version --short)" "$volume" >/dev/null
  seed=$(mktemp -d)
  for name in "$DOMAIN" "www.$DOMAIN"; do
    dir=$seed/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$name
    mkdir -p "$dir"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 90 -subj "/CN=$name" \
      -addext "subjectAltName=DNS:$name" -keyout "$dir/$name.key" -out "$dir/$name.crt" 2>/dev/null
    printf '{"sans":["%s"],"issuer_data":{"url":"https://acme-v02.api.letsencrypt.org/directory"}}' "$name" > "$dir/$name.json"
  done
  docker run --rm -v "$volume:/data" -v "$seed:/seed:ro" "$NODE_IMAGE" cp -r /seed/caddy /data/
  rm -rf "$seed"
}

by_project() { docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" "$@"; }
# The live app: during a deploy drain the old one runs beside it, set aside by name.
app_container() {
  local id
  for id in $(by_project --filter status=running --filter label=com.docker.compose.service=app); do
    case "$(docker inspect -f '{{.Name}}' "$id")" in */*-app-draining) ;; *) echo "$id"; return ;; esac
  done
}
app_url() {
  local id address
  id=$(app_container); [ -n "$id" ] || { echo 'rehearse: no running app container' >&2; return 1; }
  address=$(docker inspect -f "{{(index .NetworkSettings.Networks \"${COMPOSE_PROJECT_NAME}_default\").IPAddress}}" "$id")
  printf 'http://%s:4505\n' "$address"
}
# Everything the rehearsal's Compose project owns, volumes included. The E2B
# stand-in's sandboxes are not the project's and survive, as E2B's would.
wipe_project() {
  local ids
  ids=$(by_project); [ -z "$ids" ] || docker rm -f $ids >/dev/null
  ids=$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
  [ -z "$ids" ] || docker volume rm $ids >/dev/null
  docker network rm "${COMPOSE_PROJECT_NAME}_default" >/dev/null 2>&1 || true
}
wipe_sandboxes() {
  local ids
  docker rm -f "$FAKE_E2B" >/dev/null 2>&1 || true
  ids=$(docker ps -aq --filter label=karmax.rehearsal.sandbox); [ -z "$ids" ] || docker rm -f $ids >/dev/null
  docker network rm "$SANDBOX_NETWORK" >/dev/null 2>&1 || true
}

# The seed/verify client runs on the stack's network and calls the app with
# the headers Caddy would forward. Caddy itself is bypassed: it never gets a
# certificate for a .localhost name (its only TLS policy is the previews'
# on-demand one, whose permission check refuses it).
client() {
  docker run --rm --network "${COMPOSE_PROJECT_NAME}_default" --user "$(id -u):$(id -g)" \
    -v "$REHEARSAL:/rehearsal:ro" -v "$WORK:/work" "$NODE_IMAGE" \
    node --experimental-strip-types --no-warnings /rehearsal/client.ts "$@" \
    --app "$(app_url)" --origin "https://$DOMAIN" --state /work/state.json
}

# The public edge, probed from this host as a visitor would reach it
# (scripts/rehearsal/edge-probe.sh). FROM's result is recorded, never judged:
# it shows what the update changes.
edge_probe() { "$REHEARSAL/edge-probe.sh" "$1" "$DOMAIN" "${2:-probe}"; }
observe() {
  local name=$1 log=$2 status; shift 2
  say "$name"
  set +e; "$@" 2>&1 | tee "$LOGS/$log"; status=${PIPESTATUS[0]}; set -e
  record info "$name: $([ "$status" -eq 0 ] && echo ok || echo "not ok (exit $status; $LOGS/$log)")"
}
# Like step, except that a probe which could not run (exit 2) is a skip.
judge_edge() {
  local name=$1 log=$2 status; shift 2
  say "$name"
  set +e; "$@" 2>&1 | tee "$LOGS/$log"; status=${PIPESTATUS[0]}; set -e
  case "$status" in
    0) record ok "$name" ;;
    2) record skip "$name (could not run here; $LOGS/$log)" ;;
    *) record FAIL "$name (exit $status; $LOGS/$log)" ;;
  esac
}
# A release whose Compose file names a trusted proxy promises each client its
# own address; one that does not only gets observed.
promises_client_addresses() {
  git -C "$WORK/origin.git" show "$DEPLOY_SHA:deploy/compose.turnkey.yml" | grep -q 'KARMAX_TRUSTED_PROXY_IP'
}

# Point the app at the E2B stand-in, and admit the mock agent the rehearsal's
# tasks run on (it exists only under KARMAX_AGENT_PROVIDER=mock).
# $KARMAX_HOME/karmax.env is the operator's settings file, loaded at start (the
# real environment wins), and it lives in the data volume, so an update's new
# app reads it on its first boot.
use_fake_e2b() {
  [ -n "$E2B_HOST" ] || { echo "rehearse: the E2B stand-in has no address" >&2; return 1; }
  local id dc; id=$(app_container)
  if ! docker exec "$id" grep -q '^E2B_API_URL=' /var/lib/karmax/karmax.env 2>/dev/null; then
    docker exec "$id" sh -c "printf 'E2B_API_URL=http://%s:%s\nE2B_SANDBOX_URL=http://%s:%s\nKARMAX_AGENT_PROVIDER=mock\n' \
      $E2B_HOST $E2B_API_PORT $E2B_HOST $E2B_ENVD_PORT >> /var/lib/karmax/karmax.env"
    docker restart "$id" >/dev/null
    until docker exec "$id" node -e "fetch('http://127.0.0.1:4505/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; do sleep 2; done
    echo "The app now uses the E2B stand-in at $E2B_HOST:$E2B_API_PORT."
  fi
}

# Follows every app container the project starts (an old release's updater
# replaces a failed candidate on rollback, and its logs with it) and notes when
# each first answered /api/health/ready: the first boot.
watch_app() {
  local seen=' ' id
  trap 'kill $(jobs -p) 2>/dev/null; exit 0' TERM
  while :; do
    id=$(app_container)
    if [ -n "$id" ] && [ "${seen#* "$id" }" = "$seen" ]; then
      seen="$seen$id "
      docker logs -f "$id" > "$LOGS/app-$id.log" 2>&1 &
      (
        started=$(date +%s)
        until docker exec "$id" node -e "fetch('http://127.0.0.1:4505/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; do
          docker inspect "$id" >/dev/null 2>&1 || exit 0
          sleep 1
        done
        echo "$id $started $(date +%s)" >> "$LOGS/boots.txt"
      ) &
    fi
    sleep 1
  done
}

WATCHER=''
cleanup() {
  [ -z "$WATCHER" ] || kill "$WATCHER" 2>/dev/null || true
  [ -z "${MONITORS:-}" ] || kill $MONITORS 2>/dev/null || true
  docker logs "$FAKE_E2B" > "$LOGS/fake-e2b.log" 2>&1 || true
  jobs -p | xargs -r kill 2>/dev/null || true
  if [ "$KEEP" -eq 0 ]; then wipe_project; wipe_sandboxes; fi
  docker image rm "$COMPOSE_PROJECT_NAME-warm-app" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# ---------------------------------------------------------------- preflight
say "Rehearsing $FROM ($FROM_SHA) -> $TO ($TO_SHA) in $WORK"
docker info >/dev/null 2>&1 || die 'Docker is not running or not accessible (sudo dockerd &; sudo chmod 666 /var/run/docker.sock)'
docker compose version >/dev/null 2>&1 || die 'Docker Compose v2 is required'
command -v openssl >/dev/null 2>&1 || die 'openssl is required (it makes the certificate the edge serves)'
docker image inspect "$NODE_IMAGE" >/dev/null 2>&1 || docker pull -q "$NODE_IMAGE" >/dev/null
[ -z "$(by_project)" ] || { echo "Removing the previous rehearsal's $COMPOSE_PROJECT_NAME project…"; wipe_project; }
wipe_sandboxes
for port in 80 443; do
  [ -z "$(docker ps -q --filter "publish=$port")" ] || die "port $port is published by another container; stop it first (docker ps --filter publish=$port)"
done
# The update's replay check bundles every workflow beside the live stack.
memory_mb=$(awk '/^MemTotal:/ { t = $2 } /^SwapTotal:/ { s = $2 } END { print int((t + s) / 1024) }' /proc/meminfo)
[ "$memory_mb" -ge 3000 ] || [ "${KARMAX_SKIP_REPLAY_CHECK:-}" = 1 ] \
  || echo "rehearse: warning: ${memory_mb} MB of memory and swap; the update's replay check may run out beside the stack (add swap, or set KARMAX_SKIP_REPLAY_CHECK=1 to rehearse past it)" >&2
free_gb=$(df -Pk "$WORK" | awk 'NR == 2 { print int($4 / 1048576) }')
[ "$free_gb" -ge 10 ] || echo "rehearse: warning: only ${free_gb} GB free; image builds need several (docker builder prune -af frees cache)" >&2

# ---------------------------------------------------------------- the E2B stand-in
# Sandboxes live on a network of their own, so they outlive the stack (and the
# restore's fresh stack sees the same ones, as it would on E2B). The stand-in
# runs on this host, reached by the app through the docker0 bridge address.
E2B_HOST=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
start_fake_e2b() {
  docker build -q -t "$SANDBOX_IMAGE" -f "$REHEARSAL/sandbox.Dockerfile" "$REHEARSAL"
  docker network create "$SANDBOX_NETWORK" >/dev/null
  docker run -d --name "$FAKE_E2B" --network "$SANDBOX_NETWORK" \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$REHEARSAL:/rehearsal:ro" \
    -p "$E2B_HOST:$E2B_API_PORT:$E2B_API_PORT" -p "$E2B_HOST:$E2B_ENVD_PORT:$E2B_ENVD_PORT" "$NODE_IMAGE" \
    node --experimental-strip-types --no-warnings /rehearsal/fake-e2b.ts --host 0.0.0.0 \
    --api-port "$E2B_API_PORT" --envd-port "$E2B_ENVD_PORT" --image "$SANDBOX_IMAGE" --network "$SANDBOX_NETWORK" >/dev/null
  local attempt=0
  until docker logs "$FAKE_E2B" 2>&1 | grep -q "listening on 0.0.0.0:$E2B_ENVD_PORT"; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 50 ] || { docker logs "$FAKE_E2B"; return 1; }
    sleep 0.2
  done
  echo "E2B stand-in on $E2B_HOST:$E2B_API_PORT (envd $E2B_ENVD_PORT)"
}
step 'Start the E2B stand-in' fake-e2b-start.log start_fake_e2b || abort

# ---------------------------------------------------------------- scratch origin
# A local bare origin whose master is FROM, and an install clone of it, as on
# the VPS. The updater deploys only descendants of origin/master, so TO is
# published later as a master that contains it.
git init -q --bare "$WORK/origin.git"
git -C "$SOURCE_REPO" push -q "$WORK/origin.git" "$FROM_SHA:refs/heads/master" "$TO_SHA:refs/heads/rehearsal-to"
git clone -q "$WORK/origin.git" "$WORK/install"
if git -C "$WORK/origin.git" merge-base --is-ancestor "$FROM_SHA" "$TO_SHA"; then
  DEPLOY_SHA=$TO_SHA
else
  # Not a descendant: deploy exactly TO's tree on top of FROM. Merging instead
  # can combine the two into an app that neither revision is.
  DEPLOY_SHA=$(git -C "$WORK/origin.git" commit-tree "$TO_SHA^{tree}" -p "$FROM_SHA" -p "$TO_SHA" -m "Rehearse deploying $TO_SHA")
fi

# ---------------------------------------------------------------- warm TO's build
# The update builds TO's image while FROM's stack runs, and on a small host
# npm ci inside that build is OOM-killed. Building it now, with nothing running,
# lets the update's build come from BuildKit's cache.
warm_build() {
  local warm=$WORK/warm
  git clone -q "$WORK/origin.git" "$warm" && git -C "$warm" checkout -q --detach "$DEPLOY_SHA"
  KARMAX_DOMAIN=$DOMAIN KARMAX_PREVIEW_DOMAIN=preview.$DOMAIN POSTGRES_PASSWORD=warm \
    docker compose -p "$COMPOSE_PROJECT_NAME-warm" --project-directory "$warm/deploy" --env-file /dev/null \
    -f "$warm/deploy/compose.turnkey.yml" build --pull app
  # Keep the image until the end: with containerd's image store, removing it
  # also drops the cached layers the update's build is meant to reuse.
  rm -rf "$warm"
}
step 'Warm the TO image build (not timed as the update)' warm-build.log warm_build || abort

# ---------------------------------------------------------------- a. install FROM
cd "$WORK/install"
seed_edge_certificate
step 'a. Install FROM (deploy/karmax up)' up-from.log ./deploy/karmax up "$DOMAIN" || abort
step '   Point FROM at the E2B stand-in' e2b-from.log use_fake_e2b || abort
observe '   Edge on FROM: HTTPS through Caddy' edge-from-reach.log edge_probe reach from
observe '   Edge on FROM: each client keeps its address' edge-from-addresses.log edge_probe addresses from

# ---------------------------------------------------------------- b. seed
step 'b. Seed through the FROM API' seed.log client seed || abort
step '   Verify the seed on FROM (baseline)' verify-from.log client verify --phase from || abort
# A model login is a CLI's credential file in a config home, which no API
# writes; seed one on the volume as `claude auth login` would. Its access
# token never expires, so nothing tries to refresh it.
LOGIN_HOME=/var/lib/karmax/config-homes/claude-rehearsal
LOGIN_CREDENTIAL='{"claudeAiOauth":{"accessToken":"rehearsal-access","refreshToken":"rehearsal-refresh","expiresAt":4102444800000,"refreshTokenExpiresAt":4102444800000,"scopes":["user:inference"]}}'
seed_login() {
  local id; id=$(app_container); [ -n "$id" ] || { echo 'rehearse: no running app container'; return 1; }
  printf '%s' "$LOGIN_CREDENTIAL" | docker exec -i "$id" sh -c "umask 077 && mkdir -p $LOGIN_HOME && cat > $LOGIN_HOME/.credentials.json" || return 1
  echo "Seeded $LOGIN_HOME/.credentials.json"
}
step '   Seed a Claude login on the FROM volume' seed-login.log seed_login || abort

# ---------------------------------------------------------------- c. backup
BACKUP=$WORK/backup
step 'c. Backup (FROM deploy/karmax backup)' backup.log ./deploy/karmax backup "$BACKUP" || abort

# ---------------------------------------------------------------- d. update
# As .github/workflows/deploy.yml does on the VPS: the updater that runs is the
# deployed revision's own deploy/karmax, fetched with `git show`, so a release
# can repair the updater that deploys it. A revision with deploy/update-runner.sh
# runs it detached through the runner and is polled until it settles.
deploy_like_production() {
  local key status
  git fetch -q --prune origin '+refs/heads/master:refs/remotes/origin/master'
  git merge-base --is-ancestor "$DEPLOY_SHA" refs/remotes/origin/master || { echo 'deployment SHA is not on master'; return 1; }
  git show "$DEPLOY_SHA:deploy/karmax" > ./deploy/.karmax-update && chmod 700 ./deploy/.karmax-update
  if [ "$RUNNER" -eq 0 ] || ! git cat-file -e "$DEPLOY_SHA:deploy/update-runner.sh" 2>/dev/null; then
    ./deploy/.karmax-update update "$DEPLOY_SHA"; status=$?
    rm -f ./deploy/.karmax-update; return "$status"
  fi
  git show "$DEPLOY_SHA:deploy/update-runner.sh" > ./deploy/.karmax-runner && chmod 700 ./deploy/.karmax-runner
  key="$(date +%s)-1"
  ./deploy/.karmax-runner start "$DEPLOY_SHA" "$key" ./deploy/.karmax-update || { rm -f ./deploy/.karmax-*; return 1; }
  rm -f ./deploy/.karmax-update ./deploy/.karmax-runner
  until [ -f "deploy/.updates/$key/log" ]; do sleep 1; done
  tail -n +1 -f "deploy/.updates/$key/log" & local tailer=$! waited=0
  # The Deploy workflow gives up after 30 minutes of polling; so does this.
  while [ "$(cat "deploy/.updates/$key/status")" = running ] && [ "$waited" -lt 1800 ]; do sleep 2; waited=$((waited + 2)); done
  sleep 1; kill "$tailer" 2>/dev/null || true
  status=$(cat "deploy/.updates/$key/status")
  echo "update runner status: $status"
  [ "$status" = success ]
}
git -C "$WORK/origin.git" update-ref refs/heads/master "$DEPLOY_SHA"
if [ -n "$BEFORE_UPDATE" ]; then
  export REHEARSAL_TO_SHA=$DEPLOY_SHA
  step '   Before the update (--before-update)' before-update.log sh -c "$BEFORE_UPDATE" || true
fi
# The deploy drain's measurements (--drain): a turn running through the
# update, a request loop through the edge, and the stack's memory and
# PostgreSQL connections, sampled until the update and the drain are over.
MONITORS=''
edge_loop() {
  while :; do
    printf '%s %s\n' "$(date +%s)" "$(curl -sk --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" -o /dev/null -w '%{http_code}' "https://$DOMAIN/api/health/live" || echo 000)"
    sleep 0.2
  done
}
sample_stack() {
  local memory connections
  while :; do
    memory=$(docker stats --no-stream --format '{{.MemUsage}}' $(by_project --filter status=running) 2>/dev/null | awk '{
      value = $1; unit = $1; sub(/[A-Za-z]+$/, "", value); sub(/^[0-9.]+/, "", unit)
      total += value * (unit == "GiB" ? 1024 : unit == "MiB" ? 1 : unit == "KiB" ? 1 / 1024 : 0) } END { printf "%d", total }')
    connections=$(docker exec "$(by_project --filter label=com.docker.compose.service=postgresql | head -n 1)" \
      psql -U temporal -d postgres -Atc 'SELECT count(*) FROM pg_stat_activity' 2>/dev/null || echo '?')
    printf '%s %s %s\n' "$(date +%s)" "${memory:-?}" "$connections"
    sleep 2
  done
}
if [ -n "$DRAIN" ]; then
  sed -i '/^KARMAX_DEPLOY_DRAIN_MINUTES=/d' deploy/.turnkey.env
  printf 'KARMAX_DEPLOY_DRAIN_MINUTES=%s\n' "$DRAIN" >> deploy/.turnkey.env
  step "   A turn runs through the update (drain ${DRAIN} min)" drain-start.log client drain-start --seconds "$DRAIN_TURN" || abort
  edge_loop > "$LOGS/edge-loop.txt" 2>/dev/null & MONITORS="$MONITORS $!"
  sample_stack > "$LOGS/stack-samples.txt" 2>/dev/null & MONITORS="$MONITORS $!"
fi
# PostgreSQL as the stack reaches it, through the update: one that recreates it
# (a changed server setting or image) costs seconds without a database under
# the running app (wiki incidents/lessons § Deploy), and this measures them.
postgresql_container() { by_project --filter status=running --filter label=com.docker.compose.service=postgresql | head -n 1; }
probe_postgresql() {
  local id state
  while :; do
    id=$(postgresql_container) state=down
    [ -z "$id" ] || ! docker exec "$id" pg_isready -q -h 127.0.0.1 -U temporal -d postgres >/dev/null 2>&1 || state=ok
    printf '%s %s\n' "$(date +%s%3N)" "$state"
    sleep 0.2
  done
}
# What the probe saw: the time without a database, and how the server stopped.
postgresql_report() {
  local now; now=$(postgresql_container)
  awk 'function close_gap(at) { gap = at - from; total += gap; if (gap > max) max = gap; n++; from = 0 }
    prev == "ok" && $2 == "down" { from = $1 } prev == "down" && $2 == "ok" && from { close_gap($1) }
    { prev = $2; last = $1 } END { if (from) close_gap(last); printf "PostgreSQL out of reach during the update: %.1f s in %d gap(s), the longest %.1f s.\n", total / 1000, n, max / 1000 }' \
    "$LOGS/postgresql-probe.txt"
  if [ "$now" = "$previous_postgresql" ]; then echo 'Its container was kept.'
  else
    echo "Its container was recreated (${previous_postgresql:0:12} -> ${now:0:12}):"
    docker logs "$now" 2>&1 | grep -E 'database system was|ready to accept|redo (starts|done)' | head -n 5 || true
  fi
}
previous_postgresql=$(postgresql_container)
probe_postgresql > "$LOGS/postgresql-probe.txt" 2>/dev/null & PG_PROBE=$!
MONITORS="$MONITORS $PG_PROBE"
previous_app=$(app_container)
watch_app & WATCHER=$!
update_started=$(date +%s)
updated=0
# --by up: a setting the app's Compose service reads changes, and `up` applies it.
replace_by_up() {
  sed -i '/^KARMAX_AUTHZ_SHADOW=/d' deploy/.turnkey.env
  printf 'KARMAX_AUTHZ_SHADOW=1\n' >> deploy/.turnkey.env
  ./deploy/karmax up || return 1
  [ "$(app_container)" != "$previous_app" ] || { echo 'rehearse: `up` did not replace the app'; return 1; }
}
if [ "$BY" = up ]; then
  if step "d. Replace the app: .turnkey.env edited, then FROM's deploy/karmax up" update.log replace_by_up; then updated=1; fi
elif step "d. Update to TO (TO's deploy/karmax update ${DEPLOY_SHA:0:12})" update.log deploy_like_production; then
  deployed=$(git -C "$WORK/install" rev-parse HEAD)
  if [ "$deployed" = "$DEPLOY_SHA" ]; then updated=1
  else record FAIL "the install is at $deployed after the update, not $DEPLOY_SHA"; fi
else
  # A failed update must leave the previous release serving: its app ready and,
  # when the edge answered before, its edge too (the updater's own rollback).
  serves_again() {
    local id; id=$(app_container)
    [ -n "$id" ] || { echo 'no app container is running'; return 1; }
    docker exec "$id" node -e "fetch('http://127.0.0.1:4505/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
      || { echo 'the app is not ready'; return 1; }
    echo "The app in ${id:0:12} is ready; the install is at $(git -C "$WORK/install" rev-parse --short HEAD) (FROM is ${FROM_SHA:0:12})."
    [ "$(git -C "$WORK/install" rev-parse HEAD)" = "$FROM_SHA" ] || { echo 'the install is not back at FROM'; return 1; }
  }
  step '   After the failed update: FROM serves again' rolled-back.log serves_again || true
  judge_edge '   After the failed update: HTTPS through Caddy' rolled-back-edge.log edge_probe reach rollback
fi
kill "$PG_PROBE" 2>/dev/null || true
observe '   PostgreSQL through the update' postgresql-report.log postgresql_report
record info "   $(sed -n 1p "$LOGS/postgresql-report.log") $(sed -n 2p "$LOGS/postgresql-report.log")"
# The first boot: from the new app container's start to its first ready
# answer. The container FROM ran before the update does not count.
sleep 2
current_app=$(app_container)
if [ "$updated" -eq 1 ] && [ -n "$current_app" ] && [ "$current_app" != "$previous_app" ]; then
  boot=$(awk -v id="$current_app" '$1 == id { print $3 - $2 }' "$LOGS/boots.txt" 2>/dev/null | tail -n 1)
  [ -z "$boot" ] || timing '   First boot of TO (app start to ready)' "$boot"
fi

# ---------------------------------------------------------------- d'. the turn the update found running
drain_report() {
  local expect=finished update_ended=$1 answered
  [ "$DRAIN" != 0 ] || expect=resumed
  client drain-check --expect "$expect" | tee "$LOGS/drain-check.json" || return 1
  answered=$(sed -n 's/.*"answeredAt":\([0-9]*\).*/\1/p' "$LOGS/drain-check.json" | tail -n 1)
  [ -z "$answered" ] || echo "The turn answered $(( answered / 1000 - update_ended ))s after the update returned."
  node -e 'const r = JSON.parse(process.argv[1]); for (const x of r.resumed)
    console.log(`Resumed as attempt ${x.attempt} (cause ${x.cause ?? "unrecorded"}) ${Math.round(x.at / 1000) - Number(process.argv[2])}s after the update returned.`)' \
    "$(grep "^{" "$LOGS/drain-check.json" | tail -n 1)" "$update_ended" 2>/dev/null || true
  kill $MONITORS 2>/dev/null || true
  awk -v from="$update_started" '$1 >= from { total++; if ($2 !~ /^2/) { bad++; codes[$2]++ } } END {
    printf "Edge during the update and drain: %d requests, %d not 2xx", total, bad
    for (code in codes) printf " (%s: %d)", code, codes[code]; print "" }' "$LOGS/edge-loop.txt"
  awk '$2 != "?" && $2 > memory { memory = $2 } $3 != "?" && $3 > connections { connections = $3 } END {
    printf "Peak memory of the stack: %d MiB; peak PostgreSQL connections: %d\n", memory, connections }' "$LOGS/stack-samples.txt"
}
if [ -n "$DRAIN" ] && [ "$updated" -eq 1 ]; then
  update_ended=$(date +%s)
  timing '   The update itself (it waits for no turn)' $(( update_ended - update_started ))
  step "   The running turn $([ "$DRAIN" != 0 ] && echo 'finished where it started' || echo 'was ended and resumed')" drain-report.log drain_report "$update_ended" || true
fi

# ---------------------------------------------------------------- e. verify TO
doctor_role() {
  local out; out=$(./deploy/karmax doctor 2>&1) || { echo "$out"; return 1; }
  echo "$out"
  echo "$out" | grep -q 'as the superuser' && { echo 'rehearse: doctor reports the app connected as the superuser'; return 1; }
  echo "$out" | grep -q 'The app connects to PostgreSQL as karmax, not a superuser' \
    || { echo 'rehearse: doctor does not report the app connected as the karmax role'; return 1; }
}
# Periodic jobs (retention, reconciliation, sweeps) run at boot and then on
# timers; one that throws on real data only says so in the app's log.
background_jobs() {
  local id; id=$(app_container)
  if docker logs "$id" 2>&1 | grep -E -A12 '\] job failed|Unhandled(Promise)?Rejection|uncaughtException'; then
    echo "rehearse: the app's background jobs failed (docker logs $id)"; return 1
  fi
  echo "No background job failed in app container ${id:0:12}."
}
# From data epoch 5 the vault is rows of PostgreSQL: the volume keeps only the
# marker the previous release refuses and the retired copy of the files, and
# vault-key reads the keyrings from the database.
vault_in_database() {
  local id status entries; id=$(app_container)
  docker exec "$id" grep -q karmax-vault-moved-to-database /var/lib/karmax/vault/secrets.json \
    || { echo 'rehearse: vault/secrets.json is not the moved-to-database marker'; return 1; }
  # From data epoch 6 `entries` is a file: the note that stops an epoch 5 release.
  entries=$(docker exec "$id" sh -c 'if [ -f /var/lib/karmax/vault/entries ]; then echo sealed; else ls -A /var/lib/karmax/vault/entries; fi')
  [ "$entries" = .migrated ] || [ "$entries" = sealed ] \
    || { echo 'rehearse: vault/entries/ still holds secrets'; return 1; }
  echo "vault/entries: $entries"
  echo "Retired copy: $(docker exec "$id" sh -c 'ls /var/lib/karmax/vault/retired-epoch5/entries | grep -c json') entry files"
  status=$(docker exec "$id" npm run --silent vault-key -- status) || { echo "$status"; return 1; }
  echo "$status"
  echo "$status" | grep -Eq '^[1-9][0-9]* keyrings' || { echo 'rehearse: the database vault holds no keyrings'; return 1; }
}
moves_vault() { [ "$(git -C "$WORK/origin.git" show "$DEPLOY_SHA:deploy/data-epoch" 2>/dev/null || echo 1)" -ge 5 ]; }
# From data epoch 6 model logins are vault entries and config homes cache
# them: the seeded login is in the vault, its cache is byte for byte the
# credential seeded on FROM, and the import kept the file it found.
login_in_vault() {
  local id status; id=$(app_container)
  status=$(docker exec "$id" npm run --silent model-logins -- status 2>/dev/null) || { echo "$status"; return 1; }
  echo "$status"
  echo "$status" | grep -q '^model-login:org_personal:claude:rehearsal cache in sync' \
    || { echo 'rehearse: the seeded login is not in the vault, or its cache differs from it'; return 1; }
  [ "$(docker exec "$id" cat "$LOGIN_HOME/.credentials.json")" = "$LOGIN_CREDENTIAL" ] \
    || { echo 'rehearse: the cached credential is not the one seeded on FROM'; return 1; }
  docker exec "$id" cmp -s "$LOGIN_HOME/.credentials.json" /var/lib/karmax/retired-epoch6/config-homes/claude-rehearsal/.credentials.json \
    || { echo 'rehearse: the import did not keep the seeded credential file'; return 1; }
  echo 'The seeded login is in the vault; the cache and the retired copy are the seeded credential.'
}
moves_logins() { [ "$(git -C "$WORK/origin.git" show "$DEPLOY_SHA:deploy/data-epoch" 2>/dev/null || echo 1)" -ge 6 ]; }
if [ "$updated" -eq 0 ]; then
  record FAIL 'e. skipped: the update did not complete, so there is no TO to verify'
elif [ -z "$(app_container)" ]; then
  record FAIL 'e. no app is running after the update; nothing to verify'
else
  step 'e. Verify every record through the TO API' verify-to.log client verify --phase upgraded --resume || true
  step '   doctor: the app connects as its own role' doctor.log doctor_role || true
  step "   The app's background jobs run cleanly" jobs-to.log background_jobs || true
  ! moves_vault || step '   The vault moved into PostgreSQL (data epoch 5)' vault-to.log vault_in_database || true
  ! moves_logins || step '   The seeded login moved into the vault (data epoch 6)' login-to.log login_in_vault || true
  judge_edge 'e. Edge: HTTPS through Caddy reaches the app' edge-to-reach.log edge_probe reach to
  if promises_client_addresses; then
    judge_edge 'e. Edge: each client keeps its address' edge-to-addresses.log edge_probe addresses to
  else
    observe '   Edge on TO: each client keeps its address' edge-to-addresses.log edge_probe addresses to
  fi
fi

# ---------------------------------------------------------------- f. restore
[ -z "$WATCHER" ] || kill "$WATCHER" 2>/dev/null || true; WATCHER=''
say 'Replacing the upgraded stack with a fresh TO stack'
wipe_project
git clone -q "$WORK/origin.git" "$WORK/restore"
git -C "$WORK/restore" checkout -q --detach "$DEPLOY_SHA"
cd "$WORK/restore"
# FROM's backup may predate signed backups (every master-era one does). An
# operator restores that with --accept-unsigned-v1 and its typed confirmation,
# when TO's restore knows the flag. A signed one comes from another
# installation as far as this fresh stack is concerned (it has its own
# signing key), so it restores only with the fingerprint the backup printed,
# as after losing a host: the operator kept it off-host (--trust-key).
restore() {
  local accept=() confirm=RESTORE fingerprint
  if [ ! -f "$BACKUP/SHA256SUMS.sig" ] && grep -q -- '--accept-unsigned-v1' ./deploy/karmax; then
    accept=(--accept-unsigned-v1); confirm='RESTORE UNSIGNED'
  fi
  fingerprint=$(grep -o 'signed by SHA256:[A-Za-z0-9+/]*' "$LOGS/backup.log" | head -n 1 | cut -d' ' -f3)
  if [ -f "$BACKUP/SHA256SUMS.sig" ]; then
    [ -n "$fingerprint" ] || { echo 'rehearse: the backup is signed but its log names no fingerprint'; return 1; }
    accept+=(--trust-key "$fingerprint")
  fi
  # Backups taken by a release with per-owner data keys (data epoch 4) leave
  # the vault key out: the operator supplies the one kept off-host.
  if [ ! -f "$BACKUP/deployment-secrets/vault_key" ] && grep -q -- '--vault-key' ./deploy/karmax; then
    accept+=(--vault-key "$WORK/install/deploy/.secrets/vault_key")
  fi
  printf '%s\n' "$confirm" | ./deploy/karmax restore "${accept[@]}" "$BACKUP"
}
seed_edge_certificate
if step 'f. Install a fresh TO stack (deploy/karmax up)' up-fresh.log ./deploy/karmax up "$DOMAIN" \
  && step 'f. Restore the pre-update backup (deploy/karmax restore)' restore.log restore \
  && step '   Point the restored stack at the E2B stand-in' e2b-restore.log use_fake_e2b; then
  step 'f. Verify every record after the restore' verify-restore.log client verify --phase restored --resume || true
  step '   doctor after the restore' doctor-restore.log doctor_role || true
  step "   The restored app's background jobs run cleanly" jobs-restore.log background_jobs || true
  ! moves_vault || step '   The restored vault moved into PostgreSQL again' vault-restore.log vault_in_database || true
  ! moves_logins || step '   The restored login moved into the vault again' login-restore.log login_in_vault || true
fi

summary
[ "$FAILED" -eq 0 ]
