# syntax=docker/dockerfile:1

# TilcAI (API + reconciliation worker) as a container.
#
# Build context: parent directory containing tilcai-infrastructure.
# Private package credentials are supplied only as a BuildKit npmrc secret.

# Base images by version and digest: a tag can be republished with different contents. The Node version
# matches .nvmrc (test/unit/supply-chain.test.ts checks it); update both, and the digest, on purpose.
ARG NODE_IMAGE=node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG LITESTREAM_IMAGE=litestream/litestream:0.3.13@sha256:027eda2a89a86015b9797d2129d4dd447e8953097b4190e1d5a30b73e76d8d58

FROM ${LITESTREAM_IMAGE} AS litestream

# ── Dependencies ─────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS deps
WORKDIR /srv/tilcai-infrastructure
COPY tilcai-infrastructure/package.json tilcai-infrastructure/package-lock.json ./
# Runtime dependencies only (tsx runs the TypeScript sources), without install scripts: none of them needs one
# here (esbuild ships its binary per platform; bigint-buffer, bufferutil and utf-8-validate fall back to JS).
RUN --mount=type=secret,id=npmrc,target=/root/.npmrc,required=true npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ── Runtime ──────────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ARG VCS_REF=unknown
LABEL org.opencontainers.image.revision=$VCS_REF
LABEL org.opencontainers.image.source=https://github.com/TilcAI/tilcai-infrastructure
# ca-certificates: Litestream talks TLS to the object store.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

ENV TILCAI_ENV=testnet \
    API_HOST=0.0.0.0 \
    DATABASE_PATH=/data/tilcai.db \
    NO_COLOR=1

COPY --from=litestream /usr/local/bin/litestream /usr/local/bin/litestream
WORKDIR /srv/tilcai-infrastructure
COPY --from=deps --chown=node:node /srv/tilcai-infrastructure/node_modules ./node_modules
COPY --chown=node:node tilcai-infrastructure/package.json tilcai-infrastructure/tsconfig.json ./
COPY --chown=node:node tilcai-infrastructure/src ./src
COPY --chmod=755 tilcai-infrastructure/deploy/entrypoint.sh /usr/local/bin/tilcai-entrypoint

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787

# /health needs no key and reports whether the relayer is reachable.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.API_PORT||process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

ENTRYPOINT ["tilcai-entrypoint"]
