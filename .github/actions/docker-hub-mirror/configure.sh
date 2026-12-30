#!/usr/bin/env bash
# Add mirror.gcr.io to the Docker daemon's registry-mirrors and restart it.
#
# The daemon tries a mirror first for every docker.io reference and Docker
# Hub after it, so a Docker Hub outage or limit no longer fails a pull
# (CI #5432: node:22-slim in a test shard; CI #5530: a temporalio/admin-tools
# blob in deploy artifacts; both 502s from registry-1.docker.io), and the
# mirror's misses (it caches only images people pull) still reach Docker Hub.
# A restart, not a reload: a SIGHUP reaches docker pull but not BuildKit's
# FROM (Docker 29, containerd image store). Best effort: if the daemon will
# not take the configuration, the previous one is put back and the job pulls
# from Docker Hub alone, as before.
set -uo pipefail
mirror=${DOCKER_HUB_MIRROR:-https://mirror.gcr.io}
config=${DOCKER_DAEMON_CONFIG:-/etc/docker/daemon.json}

current=$(sudo cat "$config" 2>/dev/null || true)
[ -n "$current" ] || current='{}'
wanted=$(jq --arg mirror "$mirror" '."registry-mirrors" = ([$mirror] + ((."registry-mirrors" // []) - [$mirror]))' <<<"$current") \
  || { echo "::warning title=Docker Hub mirror::$config is not JSON; pulling from Docker Hub alone"; exit 0; }

restart() {
  sudo systemctl restart docker && for _ in $(seq 1 30); do docker info >/dev/null 2>&1 && return 0; sleep 1; done
  return 1
}
printf '%s\n' "$wanted" | sudo tee "$config" >/dev/null
if restart && docker info --format '{{json .RegistryConfig.Mirrors}}' | grep -qF "${mirror%/}"; then
  echo "Docker Hub pulls go through $mirror, then Docker Hub"
  exit 0
fi
echo "::warning title=Docker Hub mirror::the Docker daemon did not take $mirror; pulling from Docker Hub alone"
printf '%s\n' "$current" | sudo tee "$config" >/dev/null
restart || { echo '::error::the Docker daemon did not come back with its previous configuration' >&2; exit 1; }
