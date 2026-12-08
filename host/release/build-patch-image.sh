#!/usr/bin/env bash
# Build only the redistributable project stage, not the original Host or Box.
set -euo pipefail
cd "$(dirname "$0")/../.."
image="${1:-rokbot-patch:local}"
# The image reference of a local build never changes (`local` is not a tag), so prepare keys the
# prepared volume on a digest of what went into the image: project code, recipes and patch tooling.
inputs="$(
  cd host
  {
    find . -type f ! -name 'package-lock.json' -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256
    shasum -a 256 node_modules/.package-lock.json 2>/dev/null || true
  } | shasum -a 256 | cut -d' ' -f1
)"
docker build --platform linux/amd64 --label "dev.rokbot.patch-inputs-sha256=$inputs" \
  -f host/release/Dockerfile.base -t rokbot-patch-base:local host
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
cp -a LICENSE NOTICE LICENSES "$dir/"
cat > "$dir/Dockerfile" <<'EOF'
FROM rokbot-patch-base:local
COPY LICENSE NOTICE /opt/rokbot/
COPY LICENSES /opt/rokbot/LICENSES/
EOF
docker build --platform linux/amd64 -t "$image" "$dir"
