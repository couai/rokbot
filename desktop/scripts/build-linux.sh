#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$DESKTOP_DIR/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist"
ARCH="x64"

while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    *) echo "Usage: $0 [--arch x64|arm64]" >&2; exit 2 ;;
  esac
done

case "$ARCH" in
  x64|arm64) ;;
  *) echo "Unsupported Linux arch: $ARCH (expected x64 or arm64)" >&2; exit 2 ;;
esac

mkdir -p "$DIST_DIR"
VERSION="$(node -e "console.log(require('$DESKTOP_DIR/package.json').version)")"
echo "Building RokBot Linux ${ARCH} v${VERSION}..."

if [ ! -f "$REPO_ROOT/packages/web-ui/dist/index.html" ]; then
  (cd "$REPO_ROOT" && pnpm --filter @rokbot/web-ui build)
fi

(cd "$DESKTOP_DIR" && ROKBOT_BUILD_TARGET=linux node scripts/build.mjs --release)

rm -rf "$DESKTOP_DIR/release/linux-unpacked" "$DESKTOP_DIR/release/linux-arm64-unpacked" \
  "$DESKTOP_DIR/release"/*.AppImage "$DESKTOP_DIR/release"/*.deb 2>/dev/null || true

(cd "$DESKTOP_DIR" && npx electron-builder --config electron-builder.yml --linux AppImage deb --"$ARCH")

FOUND_APPIMAGE="$(ls -t "$DESKTOP_DIR/release"/*.AppImage 2>/dev/null | head -n 1 || true)"
if [ -n "$FOUND_APPIMAGE" ] && [ -f "$FOUND_APPIMAGE" ]; then
  OUT_APPIMAGE="$DIST_DIR/RokBot-linux-${ARCH}-v${VERSION}.AppImage"
  cp -f "$FOUND_APPIMAGE" "$OUT_APPIMAGE"
  chmod +x "$OUT_APPIMAGE"
  echo "LINUX_APPIMAGE=$OUT_APPIMAGE"
  sha256sum "$OUT_APPIMAGE" 2>/dev/null || shasum -a 256 "$OUT_APPIMAGE"
fi

FOUND_DEB="$(ls -t "$DESKTOP_DIR/release"/*.deb 2>/dev/null | head -n 1 || true)"
if [ -n "$FOUND_DEB" ] && [ -f "$FOUND_DEB" ]; then
  OUT_DEB="$DIST_DIR/RokBot-linux-${ARCH}-v${VERSION}.deb"
  cp -f "$FOUND_DEB" "$OUT_DEB"
  echo "LINUX_DEB=$OUT_DEB"
  sha256sum "$OUT_DEB" 2>/dev/null || shasum -a 256 "$OUT_DEB"
fi

if [ -z "$FOUND_APPIMAGE" ] && [ -z "$FOUND_DEB" ]; then
  echo "ERROR: No Linux AppImage or DEB artifacts produced." >&2
  exit 1
fi
