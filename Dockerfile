# syntax=docker/dockerfile:1.7
#
# ContractPulse images, one target per deliverable:
#
#   docker build --target cli -t contractpulse-cli .
#   docker build --target api -t contractpulse-api .
#   docker build --target web -t contractpulse-web .
#
# All three build from the same workspace stage, so they always ship the same
# comparison engine. See docs/containers.md.

ARG NODE_IMAGE=node:22-bookworm-slim
ARG PNPM_VERSION=9.15.0

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NEXT_TELEMETRY_DISABLED=1
# Prisma's query engine needs OpenSSL; ca-certificates for HTTPS from the web server.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "pnpm@${PNPM_VERSION}" --prefix /usr/local \
 && pnpm --version

# ---------------------------------------------------------------------------
# Build the whole workspace once.
FROM base AS build
WORKDIR /repo
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/cli/package.json packages/cli/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
# No lockfile is committed yet, so dependencies resolve from package.json ranges.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --no-frozen-lockfile --config.manage-package-manager-versions=false
COPY packages packages
ENV CONTRACTPULSE_WEB_STANDALONE=1
RUN pnpm -r build

# Production-only copies of the CLI and the API with their own node_modules.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @contractpulse/cli deploy --prod /out/cli \
 && pnpm --filter @contractpulse/api deploy --prod /out/api \
 && cd /out/api && ./node_modules/.bin/prisma generate

# ---------------------------------------------------------------------------
# CLI: validate, diff and pr-check on mounted files.
#   docker run --rm -v "$PWD:/work" contractpulse-cli diff old.json new.json
FROM ${NODE_IMAGE} AS cli
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out/cli /app
USER node
WORKDIR /work
ENTRYPOINT ["node", "/app/dist/index.js"]
CMD ["--help"]

# ---------------------------------------------------------------------------
# Registry API. Needs DATABASE_URL. Run `migrate` (and optionally `seed`) as a
# one-off command before starting new versions:
#   docker run --rm -e DATABASE_URL=… contractpulse-api migrate
FROM base AS api
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001
WORKDIR /app
COPY --from=build --chown=node:node /out/api /app
COPY --chmod=0755 packages/api/docker-entrypoint.sh /usr/local/bin/contractpulse-api
USER node
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["contractpulse-api"]
CMD ["serve"]

# ---------------------------------------------------------------------------
# Web UI: Next.js standalone server. Needs CONTRACTPULSE_API_URL and
# CONTRACTPULSE_API_TOKEN at run time (read on the server only).
FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000
WORKDIR /app
COPY --from=build --chown=node:node /repo/packages/web/.next/standalone /app
COPY --from=build --chown=node:node /repo/packages/web/.next/static /app/packages/web/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "packages/web/server.js"]
