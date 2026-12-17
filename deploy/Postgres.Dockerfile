# PostgreSQL with WAL-G for continuous off-host backups (deploy/postgres/pg-backup.sh;
# wiki ops/production-tavya). Same major version and data format as the stock
# image it extends; with no backup settings it behaves exactly like it.
# Digest-pinned like every base image; Dependabot proposes each refresh.
FROM postgres:16@sha256:ca0bd484cb98bf4b24eb1010e73fb3fcbd6714d240fbc1a10eea5b7dbecb641d

# The data directory's major version must match the image's: a different
# POSTGRES_VERSION in .turnkey.env needs this file's FROM moved with it, never a
# silent mismatch.
ARG POSTGRES_VERSION=16
RUN [ "$POSTGRES_VERSION" = 16 ] || { echo "Postgres.Dockerfile pins PostgreSQL 16, not $POSTGRES_VERSION" >&2; exit 1; }

# WAL-G v3.0.9 (2026-08-20), the Ubuntu 22.04 build: it needs glibc 2.35, and
# the Debian base has a newer one (trixie, 2.41, in October 2026). The checksums
# are the release's own .sha256 files; a new version needs both updated.
ARG TARGETARCH
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) asset=wal-g-pg-22.04-amd64; sum=d6795c663894d836ba20840bffe8970aed81bbe25d3151bd4951f6f9c362def9 ;; \
      arm64) asset=wal-g-pg-22.04-aarch64; sum=072eb4a4a119f817e1fa888c64a776b01e3453b2e0d967a67d149adb18fde652 ;; \
      *) echo "no WAL-G build for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl jq; \
    # Backoff as .github/actions/pinned-download/fetch.sh (the Actions cache
    # cannot reach a Docker build): eight tries over ~3 min, a fresh query string
    # each, a wrong checksum never kept. curl's own --retry 3 gave up after four
    # 504s in 7 s (CI #3437, 2026-12-01, task #1142).
    url="https://github.com/wal-g/wal-g/releases/download/v3.0.9/$asset"; delay=2; \
    for attempt in 1 2 3 4 5 6 7 8; do \
      target=$url; if [ "$attempt" -gt 1 ]; then target="$url?attempt=$attempt"; fi; \
      if curl -fsSL --connect-timeout 20 --max-time 300 -o /usr/local/bin/wal-g "$target" \
        && echo "$sum  /usr/local/bin/wal-g" | sha256sum -c --quiet -; then break; fi; \
      rm -f /usr/local/bin/wal-g; \
      if [ "$attempt" = 8 ]; then echo "wal-g: $url: gave up after 8 attempts" >&2; exit 1; fi; \
      echo "wal-g: $url: download failed (attempt $attempt/8)" >&2; \
      sleep "$delay"; delay=$(( delay * 2 > 60 ? 60 : delay * 2 )); \
    done; \
    chmod 755 /usr/local/bin/wal-g; \
    apt-get purge -y --auto-remove curl; \
    rm -rf /var/lib/apt/lists/*; \
    wal-g --version

COPY --chmod=755 postgres/pg-backup.sh /usr/local/bin/karmax-pg-backup
# The server's entrypoint in compose.turnkey.yml: memory sized to the container's cap.
COPY --chmod=755 postgres/postgres-memory.sh /usr/local/bin/karmax-postgres
