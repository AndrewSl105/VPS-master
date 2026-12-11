# syntax=docker/dockerfile:1.7
# ── Build: install workspace, build web (Vite) + api (tsup), produce a pruned prod node_modules ──
FROM node:22-bookworm-slim AS build
RUN npm i -g pnpm@10.34.7
ENV CI=true npm_config_store_dir=/pnpm-store
WORKDIR /src

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=panel-pnpm,target=/pnpm-store pnpm install --frozen-lockfile

COPY . .
RUN pnpm -r build
RUN --mount=type=cache,id=panel-pnpm,target=/pnpm-store \
    pnpm --filter @panel/api deploy --prod --legacy /out

# ── Runtime ──
FROM node:22-bookworm-slim
# git + ssh for cloning; docker CLI with compose/buildx plugins to drive the host daemon via the socket.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git openssh-client \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
    > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin docker-buildx-plugin \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*
ARG PANEL_VERSION=0.1.0
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/var/lib/panel \
    WEB_DIST=/app/public \
    MIGRATIONS_DIR=/app/drizzle \
    SCRIPTS_DIR=/app/scripts \
    PANEL_VERSION=${PANEL_VERSION}
WORKDIR /app

COPY --from=build /out/node_modules ./node_modules
COPY --from=build /out/package.json ./package.json
COPY --from=build /src/apps/api/dist ./dist
COPY --from=build /src/apps/api/drizzle ./drizzle
COPY --from=build /src/apps/web/dist ./public
# Shell scripts the panel uploads to servers it adds (node-bootstrap.sh).
COPY --from=build /src/scripts ./scripts

LABEL panel.managed=system org.opencontainers.image.title=panel org.opencontainers.image.version=${PANEL_VERSION}
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--enable-source-maps", "dist/server.js"]
