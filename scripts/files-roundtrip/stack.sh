#!/usr/bin/env bash
# A throwaway hosted tavya for the Files round trip (scripts/files-roundtrip/README.md):
#
#   scripts/files-roundtrip/stack.sh up <sha>     # install <sha>'s turnkey stack, fresh
#   scripts/files-roundtrip/stack.sh down         # remove it, volumes and sandboxes included
#
# The stack is production's (deploy/karmax up: PostgreSQL, Temporal, the app,
# Caddy) as its own Compose project, with the object store on S3/R2 from
# /opt/rt/secrets/{s3_access_key_id,s3_secret_access_key} and
# RT_S3_ENDPOINT/RT_S3_BUCKET, its own KARMAX_INSTANCE, and worlds from the
# rehearsal's local E2B stand-in (scripts/rehearsal/fake-e2b.ts: one container
# per sandbox running E2B's own envd; paused sandboxes resume on a request, as
# E2B's do with autoResume). Agents are the mock. Its name
# (roundtrip.invalid) has no DNS: Caddy serves a certificate from a private CA
# made here, every sandbox gets the name in /etc/hosts and trusts the CA, and
# so does this host (127.0.0.1). Run as root on the test server.
set -euo pipefail

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
REHEARSAL=$REPO/scripts/rehearsal
ROOT=${RT_ROOT:-/opt/rt}
DOMAIN=${RT_DOMAIN:-roundtrip.invalid}
INSTANCE=${RT_INSTANCE:-roundtrip}
export COMPOSE_PROJECT_NAME=karmax-rt
NODE_IMAGE=node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c
SANDBOX_BASE=karmax-rehearsal-sandbox
SANDBOX_IMAGE=karmax-rt-sandbox
SANDBOX_NETWORK=karmax-rt-sandboxes
FAKE_E2B=karmax-rt-e2b
E2B_API_PORT=13000
E2B_ENVD_PORT=13001
SANDBOX_MEMORY_MB=${RT_SANDBOX_MEMORY_MB:-6144}

die() { echo "stack: $*" >&2; exit 1; }
say() { printf '\n== %s\n' "$*"; }

by_project() { docker ps -aq --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" "$@"; }
app_container() { by_project --filter status=running --filter label=com.docker.compose.service=app | head -n 1; }

down() {
  local ids
  ids=$(by_project); [ -z "$ids" ] || docker rm -f $ids >/dev/null
  ids=$(docker volume ls -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
  [ -z "$ids" ] || docker volume rm $ids >/dev/null
  docker network rm "${COMPOSE_PROJECT_NAME}_default" >/dev/null 2>&1 || true
  docker rm -f "$FAKE_E2B" >/dev/null 2>&1 || true
  ids=$(docker ps -aq --filter label=karmax.rehearsal.sandbox); [ -z "$ids" ] || docker rm -f $ids >/dev/null
  docker network rm "$SANDBOX_NETWORK" >/dev/null 2>&1 || true
  rm -rf "$ROOT/install"
  echo 'stack: removed'
}

# A private CA and a certificate for $DOMAIN signed by it, made once.
make_ca() {
  local ca=$ROOT/ca
  [ -s "$ca/ca.crt" ] && return 0
  mkdir -p "$ca" && chmod 700 "$ca"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 30 -subj '/CN=tavya round trip test CA' \
    -keyout "$ca/ca.key" -out "$ca/ca.crt" 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=$DOMAIN" \
    -keyout "$ca/site.key" -out "$ca/site.csr" 2>/dev/null
  printf 'subjectAltName=DNS:%s,DNS:www.%s\n' "$DOMAIN" "$DOMAIN" > "$ca/san.ext"
  openssl x509 -req -in "$ca/site.csr" -CA "$ca/ca.crt" -CAkey "$ca/ca.key" -CAcreateserial -days 30 \
    -extfile "$ca/san.ext" -out "$ca/site.crt" 2>/dev/null
}

# Caddy loads a certificate it finds in its storage instead of asking an ACME
# CA (as scripts/rehearse-upgrade.sh seeds one), so HTTPS works offline.
seed_certificate() {
  local volume="${COMPOSE_PROJECT_NAME}_caddy_data" seed name dir
  docker volume inspect "$volume" >/dev/null 2>&1 || docker volume create \
    --label "com.docker.compose.project=$COMPOSE_PROJECT_NAME" --label com.docker.compose.volume=caddy_data \
    --label com.docker.compose.version="$(docker compose version --short)" "$volume" >/dev/null
  seed=$(mktemp -d)
  for name in "$DOMAIN" "www.$DOMAIN"; do
    dir=$seed/caddy/certificates/acme-v02.api.letsencrypt.org-directory/$name
    mkdir -p "$dir"
    cp "$ROOT/ca/site.key" "$dir/$name.key"; cat "$ROOT/ca/site.crt" "$ROOT/ca/ca.crt" > "$dir/$name.crt"
    printf '{"sans":["%s"],"issuer_data":{"url":"https://acme-v02.api.letsencrypt.org/directory"}}' "$name" > "$dir/$name.json"
  done
  docker run --rm -v "$volume:/data" -v "$seed:/seed:ro" "$NODE_IMAGE" cp -r /seed/caddy /data/
  rm -rf "$seed"
}

start_fake_e2b() {
  docker build -q -t "$SANDBOX_BASE" -f "$REHEARSAL/sandbox.Dockerfile" "$REHEARSAL" >/dev/null
  local context; context=$(mktemp -d)
  cp "$ROOT/ca/ca.crt" "$context/roundtrip-ca.crt"
  printf 'FROM %s\nUSER root\nCOPY roundtrip-ca.crt /usr/local/share/ca-certificates/roundtrip-ca.crt\nRUN update-ca-certificates >/dev/null\nENV NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/roundtrip-ca.crt\n' \
    "$SANDBOX_BASE" > "$context/Dockerfile"
  docker build -q -t "$SANDBOX_IMAGE" "$context" >/dev/null; rm -rf "$context"
  docker network create "$SANDBOX_NETWORK" >/dev/null
  local gateway; gateway=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
  docker run -d --name "$FAKE_E2B" --network "$SANDBOX_NETWORK" \
    -v /var/run/docker.sock:/var/run/docker.sock -v "$REHEARSAL:/rehearsal:ro" \
    -p "$gateway:$E2B_API_PORT:$E2B_API_PORT" -p "$gateway:$E2B_ENVD_PORT:$E2B_ENVD_PORT" "$NODE_IMAGE" \
    node --experimental-strip-types --no-warnings /rehearsal/fake-e2b.ts --host 0.0.0.0 \
    --api-port "$E2B_API_PORT" --envd-port "$E2B_ENVD_PORT" --image "$SANDBOX_IMAGE" --network "$SANDBOX_NETWORK" \
    --memory-mb "$SANDBOX_MEMORY_MB" --add-host "$DOMAIN:host-gateway" --auto-resume >/dev/null
  for _ in $(seq 50); do docker logs "$FAKE_E2B" 2>&1 | grep -q "listening on 0.0.0.0:$E2B_ENVD_PORT" && break; sleep 0.2; done
  E2B_HOST=$gateway
  echo "E2B stand-in on $E2B_HOST:$E2B_API_PORT, sandboxes of $SANDBOX_MEMORY_MB MiB"
}

ready() { docker exec "$1" node -e "fetch('http://127.0.0.1:4505/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; }

up() {
  local sha=$1
  [ -n "$sha" ] || die 'usage: stack.sh up <sha>'
  for f in s3_access_key_id s3_secret_access_key; do [ -s "$ROOT/secrets/$f" ] || die "missing $ROOT/secrets/$f"; done
  [ -n "${RT_S3_ENDPOINT:-}" ] && [ -n "${RT_S3_BUCKET:-}" ] || die 'set RT_S3_ENDPOINT and RT_S3_BUCKET'
  down >/dev/null
  make_ca
  grep -q " $DOMAIN\$" /etc/hosts || echo "127.0.0.1 $DOMAIN" >> /etc/hosts
  say "Install $sha as $COMPOSE_PROJECT_NAME ($DOMAIN, instance $INSTANCE)"
  git -C "$REPO" worktree remove --force "$ROOT/install" 2>/dev/null || true
  git -C "$REPO" worktree add -q --detach "$ROOT/install" "$sha"
  # deploy/karmax deploys only what origin/master contains: make this checkout its own origin.
  git -C "$ROOT/install" update-ref refs/remotes/origin/master "$sha"
  local env=$ROOT/install/deploy/.turnkey.env secrets=$ROOT/install/deploy/.secrets
  mkdir -p "$secrets" && chmod 700 "$secrets"
  install -m 600 "$ROOT/secrets/s3_access_key_id" "$secrets/s3_access_key_id"
  install -m 600 "$ROOT/secrets/s3_secret_access_key" "$secrets/s3_secret_access_key"
  cat > "$env" <<ENV
KARMAX_INSTANCE=$INSTANCE
KARMAX_OBJECT_STORE=s3
KARMAX_S3_ENDPOINT=$RT_S3_ENDPOINT
KARMAX_S3_BUCKET=$RT_S3_BUCKET
KARMAX_S3_REGION=auto
KARMAX_APP_MEM_LIMIT=${RT_APP_MEM_LIMIT:-2560m}
ENV
  seed_certificate
  start_fake_e2b
  (cd "$ROOT/install" && ./deploy/karmax up "$DOMAIN")
  local id; id=$(app_container); [ -n "$id" ] || die 'no app container'
  docker exec "$id" sh -c "printf 'E2B_API_URL=http://%s:%s\nE2B_SANDBOX_URL=http://%s:%s\nKARMAX_AGENT_PROVIDER=mock\n' \
    $E2B_HOST $E2B_API_PORT $E2B_HOST $E2B_ENVD_PORT >> /var/lib/karmax/karmax.env"
  docker restart "$id" >/dev/null
  until ready "$id"; do sleep 2; done
  curl -fsS --cacert "$ROOT/ca/ca.crt" "https://$DOMAIN/api/health/ready"; echo
  echo "stack: $sha is up at https://$DOMAIN (app container ${id:0:12})"
}

case "${1:-}" in
  up) up "${2:-}" ;;
  down) down ;;
  *) die 'usage: stack.sh up <sha> | down' ;;
esac
