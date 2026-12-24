#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$DESKTOP_DIR/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist"
mkdir -p "$DIST_DIR"

VERSION="$(node -e "console.log(require('$DESKTOP_DIR/package.json').version)")"
echo "Building RokBot Windows x64 v${VERSION}..."

if [ ! -d "$REPO_ROOT/packages/web-ui/dist" ]; then
  (cd "$REPO_ROOT" && pnpm --filter @rokbot/web-ui build)
fi

(cd "$DESKTOP_DIR" && ROKBOT_BUILD_TARGET=win node scripts/build.mjs --release)

EXTRA_FLAGS=()
if [ "$(uname -s)" = "Darwin" ] && ! command -v wine >/dev/null 2>&1; then
  echo "NOTE: Building on macOS without Wine; disabling executable resource editing/signing."
  EXTRA_FLAGS+=("-c.win.signAndEditExecutable=false")
fi

rm -rf "$DESKTOP_DIR/release/win-unpacked" "$DESKTOP_DIR/release"/RokBot-*"win"*.zip "$DESKTOP_DIR/release"/RokBot\ Setup*.exe 2>/dev/null || true

NSIS_OK=0
if (cd "$DESKTOP_DIR" && npx electron-builder --config electron-builder.yml --win nsis zip --x64 "${EXTRA_FLAGS[@]}"); then
  NSIS_OK=1
else
  echo "WARN: NSIS + ZIP failed on this host (likely Wine unavailable for NSIS); retrying ZIP target..."
  (cd "$DESKTOP_DIR" && npx electron-builder --config electron-builder.yml --win zip --x64 "${EXTRA_FLAGS[@]}")
fi

OUT_ZIP="$DIST_DIR/RokBot-win-x64-v${VERSION}.zip"
FOUND_ZIP="$(ls -t "$DESKTOP_DIR/release"/RokBot-*"${VERSION}"*-win.zip "$DESKTOP_DIR/release"/RokBot-*"${VERSION}"*.zip 2>/dev/null | grep -i win | head -n 1 || true)"
if [ -n "$FOUND_ZIP" ] && [ -f "$FOUND_ZIP" ]; then
  cp -f "$FOUND_ZIP" "$OUT_ZIP"
  echo "WIN_ZIP=$OUT_ZIP"
  shasum -a 256 "$OUT_ZIP"
fi

if [ "$NSIS_OK" = "1" ]; then
  OUT_EXE="$DIST_DIR/RokBot-win-x64-v${VERSION}-setup.exe"
  FOUND_EXE="$(ls -t "$DESKTOP_DIR/release"/RokBot-win-x64-v"${VERSION}"-setup.exe "$DESKTOP_DIR/release"/RokBot\ Setup\ "${VERSION}".exe "$DESKTOP_DIR/release"/*setup*.exe "$DESKTOP_DIR/release"/*Setup*.exe 2>/dev/null | head -n 1 || true)"
  if [ -n "$FOUND_EXE" ] && [ -f "$FOUND_EXE" ]; then
    cp -f "$FOUND_EXE" "$OUT_EXE"
    echo "WIN_EXE=$OUT_EXE"
    shasum -a 256 "$OUT_EXE"
  fi
fi

# Verify Windows ZIP ships rokbot-tailcat.exe and no macOS Mach-O rokbot-tailcat
if [ -f "$OUT_ZIP" ]; then
  ZIP_LIST="$(unzip -l "$OUT_ZIP")"
  if grep -qE "rokbot-tailcat([^.]|$)" <<< "$ZIP_LIST"; then
    echo "ERROR: macOS rokbot-tailcat binary leaked into Windows ZIP!" >&2
    exit 1
  fi
  if [ -f "$DESKTOP_DIR/build/tailcat-win/rokbot-tailcat.exe" ]; then
    if ! grep -q "rokbot-tailcat.exe" <<< "$ZIP_LIST"; then
      echo "ERROR: Windows ZIP is missing rokbot-tailcat.exe!" >&2
      exit 1
    fi
    echo "Verified: Windows ZIP includes rokbot-tailcat.exe and no macOS binary."
  else
    echo "Verified: Windows ZIP contains no macOS rokbot-tailcat binary."
  fi
  ls -lh "$OUT_ZIP"
fi
