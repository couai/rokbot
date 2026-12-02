# Thin overlay that adds the RokBot execution gateway to the box image.
#
# The upstream box image (ghcr.io/hongfaqiu/rokbot-box-input) ships the Debian userland,
# the desktop stack and start-sand-box, but it does not contain the 7 execution-gateway
# modules that the host-direct Instabox template needs. They are vendored plus-only code
# with no npm dependencies (node: builtins only), so they are copied in verbatim here
# instead of being bundled by the caller.
#
# Build from the repository root so the COPY paths below resolve:
#   docker build -f host/docker/box-gateway/Dockerfile -t rokbot-box-input:<sha> .
ARG BOX_BASE=ghcr.io/hongfaqiu/rokbot-box-input:7891cb0
FROM ${BOX_BASE}

COPY host/docker/box-gateway/deploy/ /opt/sand/sand-host/gateway/deploy/
COPY host/docker/box-gateway/clients/ /opt/sand/sand-host/gateway/clients/
COPY host/docker/box-gateway/runtime/ /opt/sand/sand-host/gateway/runtime/
COPY host/docker/box-gateway/server/ /opt/sand/sand-host/gateway/server/
COPY host/docker/box-gateway/gateway-files.txt /opt/sand/sand-host/gateway/gateway-files.txt

# Fail the build instead of shipping a half-populated overlay.
RUN set -eu; \
    d=/opt/sand/sand-host/gateway; \
    while IFS= read -r rel; do \
      [ -n "$rel" ] || continue; \
      [ -f "$d/$rel" ] || { echo "missing gateway file: $d/$rel" >&2; exit 1; }; \
    done < "$d/gateway-files.txt"; \
    command -v node >/dev/null || { echo "node is missing from the box image" >&2; exit 1; }; \
    /usr/local/bin/node --check "$d/deploy/execution-gateway.mjs" 2>/dev/null || /usr/bin/env node --check "$d/deploy/execution-gateway.mjs"; \
    echo "gateway overlay ok"
