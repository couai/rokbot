# syntax=docker/dockerfile:1
# Cleanroom @rokbot/host container image.
# Supports build context = repository root (used by box/docker-compose.yml):
# reuses pre-built packages/host/dist and packages/web-ui/dist when present (CI fast path),
# and builds missing bundles automatically via pnpm on a fresh checkout.
# Also supports standalone build context = packages/host after `pnpm --filter @rokbot/host build`.
FROM --platform=$BUILDPLATFORM golang:1.27-bookworm AS tailcat-build
ARG TARGETOS=linux
ARG TARGETARCH
ARG GOPROXY=
ENV GOTOOLCHAIN=auto
WORKDIR /tailcat-build
COPY . /src
RUN set -e; \
  mkdir -p /out; \
  if [ -f /src/tailcat/go.mod ]; then \
    cd /src/tailcat; \
    if [ -n "${GOPROXY}" ]; then export GOPROXY="${GOPROXY}"; fi; \
    CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} \
      go build -trimpath -ldflags="-s -w" -o /out/rokbot-tailcat ./cmd/rokbot-tailcat; \
    chmod 755 /out/rokbot-tailcat; \
  fi

FROM node:24-bookworm-slim AS build

ARG DEBIAN_MIRROR=

RUN if [ -n "${DEBIAN_MIRROR}" ]; then \
      MIRROR_URL="${DEBIAN_MIRROR}"; \
      case "${MIRROR_URL}" in http://*|https://*) ;; *) MIRROR_URL="http://${MIRROR_URL}" ;; esac; \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://deb.debian.org/debian-security|${MIRROR_URL}/debian-security|g; s|http://deb.debian.org/debian|${MIRROR_URL}/debian|g" /etc/apt/sources.list.d/debian.sources; \
      elif [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://deb.debian.org/debian-security|${MIRROR_URL}/debian-security|g; s|http://deb.debian.org/debian|${MIRROR_URL}/debian|g" /etc/apt/sources.list; \
      fi; \
    fi \
  && apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY . /src
WORKDIR /app

RUN --mount=type=cache,id=rokbot-pnpm-store,target=/pnpm-store \
  set -e; \
  if [ -f /src/packages/host/package.json ]; then \
    PKG=/src/packages/host; \
    if [ -f /src/pnpm-workspace.yaml ] && { [ ! -f "$PKG/dist/cli.standalone.mjs" ] || [ ! -f "$PKG/dist/doc-extract-worker.mjs" ] || [ ! -f /src/packages/web-ui/dist/index.html ]; }; then \
      cd /src; \
      export COREPACK_ENABLE_DOWNLOAD_PROMPT=0; \
      export PNPM_STORE_DIR=/pnpm-store; \
      PNPM_SPEC="$(node -p "require('./package.json').packageManager || 'pnpm@12.16.1'")"; \
      if command -v corepack >/dev/null 2>&1; then \
        corepack enable && corepack prepare "${PNPM_SPEC}" --activate; \
      else \
        npm install -g "${PNPM_SPEC}"; \
      fi; \
      pnpm install --frozen-lockfile --filter @rokbot/host... --filter @rokbot/web-ui...; \
      pnpm --filter @rokbot/protocol build; \
      if [ ! -f "$PKG/dist/cli.standalone.mjs" ] || [ ! -f "$PKG/dist/doc-extract-worker.mjs" ]; then \
        pnpm --filter @rokbot/host build; \
      fi; \
      if [ ! -f /src/packages/web-ui/dist/index.html ]; then \
        pnpm --filter @rokbot/design-tokens build; \
        pnpm --filter @rokbot/web-ui build; \
      fi; \
      cd /app; \
    fi; \
  else \
    PKG=/src; \
  fi; \
  if [ ! -f "$PKG/dist/cli.standalone.mjs" ] || [ ! -f "$PKG/dist/doc-extract-worker.mjs" ]; then \
    echo "Missing $PKG/dist/cli.standalone.mjs or $PKG/dist/doc-extract-worker.mjs; build @rokbot/host first or build with repository root context." >&2; \
    exit 1; \
  fi; \
  cp "$PKG/package.json" /app/package.json; \
  cp -r "$PKG/dist" /app/dist; \
  if [ -d "$PKG/locales" ]; then cp -r "$PKG/locales" /app/locales; else mkdir -p /app/locales; fi; \
  if [ -f "$PKG/start-container.mjs" ]; then cp "$PKG/start-container.mjs" /app/start-container.mjs; fi; \
  if [ -d /src/packages/web-ui/dist ]; then \
    cp -r /src/packages/web-ui/dist /app/web-dist; \
  else \
    mkdir -p /app/web-dist; \
  fi; \
  node -e "const p=JSON.parse(require('fs').readFileSync('/app/package.json','utf8')); delete p.dependencies['@rokbot/protocol']; delete p.devDependencies; require('fs').writeFileSync('/app/package.json', JSON.stringify(p,null,2));"; \
  npm install --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim AS runtime
ARG DEBIAN_MIRROR=
WORKDIR /app
RUN if [ -n "${DEBIAN_MIRROR}" ]; then \
      MIRROR_URL="${DEBIAN_MIRROR}"; \
      case "${MIRROR_URL}" in http://*|https://*) ;; *) MIRROR_URL="http://${MIRROR_URL}" ;; esac; \
      if [ -f /etc/apt/sources.list.d/debian.sources ]; then \
        sed -i "s|http://deb.debian.org/debian-security|${MIRROR_URL}/debian-security|g; s|http://deb.debian.org/debian|${MIRROR_URL}/debian|g" /etc/apt/sources.list.d/debian.sources; \
      elif [ -f /etc/apt/sources.list ]; then \
        sed -i "s|http://deb.debian.org/debian-security|${MIRROR_URL}/debian-security|g; s|http://deb.debian.org/debian|${MIRROR_URL}/debian|g" /etc/apt/sources.list; \
      fi; \
    fi \
  && apt-get update && apt-get install -y --no-install-recommends ca-certificates fonts-wqy-zenhei fontconfig \
  && fc-cache -f >/dev/null 2>&1 || true \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=18990 \
    ROKBOT_DATA_DIR=/data \
    ROKBOT_WEB_DIST=/app/web-dist \
    ROKBOT_DEMO_LLM=1

COPY --from=tailcat-build /out/ /usr/local/bin/
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/locales ./locales
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/web-dist ./web-dist
COPY --from=build /app/start-container.mjs ./start-container.mjs

VOLUME ["/data"]
EXPOSE 18990

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||18990)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/start-container.mjs"]
