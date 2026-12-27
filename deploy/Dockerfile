# Digest-pinned; Dependabot (.github/dependabot.yml) proposes each refresh.
FROM node:26-bookworm-slim@sha256:bc0a2afd3b74ce12222fc8bab99271e66257f021078f5f4a5d687a77d280c1d9 AS dependencies

WORKDIR /app
COPY package.json package-lock.json ./
# npm ci installs the pinned restic (postinstall) that saves project resources.
COPY scripts/fetch-restic.mjs ./scripts/
COPY src/world/restic-release.json ./src/world/
RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential bzip2 python3 \
    && npm ci --omit=dev \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*
# Static tools tavya runs inside worlds (the share guard, agents' mount namespaces):
# built here, so worlds without a compiler get them too (src/world/world-tools.ts).
COPY scripts/build-world-tools.mjs ./scripts/
COPY src/world/tools ./src/world/tools
RUN node scripts/build-world-tools.mjs /app/world-tools

FROM node:26-bookworm-slim@sha256:bc0a2afd3b74ce12222fc8bab99271e66257f021078f5f4a5d687a77d280c1d9

ENV NODE_ENV=production \
    KARMAX_HOME=/var/lib/karmax \
    KARMAX_HOST=0.0.0.0 \
    KARMAX_PORT=4505

RUN apt-get update \
    && apt-get install -y --no-install-recommends age bash ca-certificates curl dumb-init gh git gnupg openssh-client python3 ripgrep util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 10001 --create-home --shell /bin/bash karmax \
    && mkdir -p /app /var/lib/karmax /run/derive \
    && chown -R karmax:karmax /var/lib/karmax /run/derive \
    && chmod 700 /run/derive

WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/world-tools ./world-tools
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
COPY web ./web
COPY vendor ./vendor
# The browser extension: its site list and policy are the server's too, and /download serves it (wiki features/browser-extension).
COPY browser-extension ./browser-extension
# VM-world provisioning runs the browser environment's render smoke test (src/world/vm/provision.ts).
COPY environments/browser/smoke.mjs ./environments/browser/smoke.mjs
USER karmax
# Last, so a new commit rebuilds nothing above. The commit this image was built
# from: readiness reports it, and a deploy refuses an image labelled with any
# other (deploy/karmax update --image).
ARG KARMAX_REVISION=
ENV KARMAX_REVISION=$KARMAX_REVISION
LABEL org.opencontainers.image.revision=$KARMAX_REVISION
# How this release judges another container's processes on the shared data volume
# (LIVENESS_PROTOCOL, src/util/process-liveness.ts): deploy/karmax drains only
# between two releases that judge them alike.
LABEL io.tavya.liveness="1"

EXPOSE 4505
VOLUME ["/var/lib/karmax"]
# A boot opens every cloud world's reference, runs migrations and probes the
# coordinators: minutes on a large installation. Failures inside the start
# period do not count, and the first passing check ends it.
HEALTHCHECK --interval=20s --timeout=5s --start-period=10m --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4505/api/health/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
# The gateway's heap comes from the container's memory budget (RT-35;
# src/runtime/memory-budget.ts), which also sizes the worker child's heaps.
CMD ["sh", "-c", "heap=$(node --import tsx src/runtime/memory-budget.ts gateway) || exit 1; exec node --max-old-space-size=\"$heap\" --import tsx src/main.ts"]
