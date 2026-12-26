#!/usr/bin/env bash
# Build, Developer ID sign, notarize, staple, and restage RokBot Desktop (macOS).
# Modeled on strata-manager/scripts/macos-notary.sh and ci.yml.
# Never prints private keys, p12 passwords, or API key contents.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$DESKTOP_DIR/.." && pwd)"
DEFAULT_ZIP="/Users/hongfaqiu/Downloads/BlankRun-AppleSigning.zip"
SIGNING_ZIP="${ROKBOT_APPLE_SIGNING_ZIP:-$DEFAULT_ZIP}"
TEAM_ID="${APPLE_TEAM_ID:-33R6USA42W}"
API_KEY_ID="${APPLE_API_KEY:-Q94W878YZC}"
API_ISSUER="${APPLE_API_ISSUER:-79acf4f0-670c-4152-a7cd-9467e671b1c9}"
ARCH="${ROKBOT_MAC_ARCH:-arm64}"
OUT_DMG="${ROKBOT_MAC_OUT_DMG:-$ROOT_DIR/dist/RokBot-mac-${ARCH}-signed.dmg}"
OUT_APP_ZIP="${ROKBOT_MAC_OUT_ZIP:-$ROOT_DIR/dist/RokBot-mac-${ARCH}-signed.zip}"
SKIP_NOTARIZE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --signing-zip) SIGNING_ZIP="$2"; shift 2 ;;
    --arch) ARCH="$2"; shift 2 ;;
    --skip-notarize) SKIP_NOTARIZE=1; shift ;;
    --out-dmg) OUT_DMG="$2"; shift 2 ;;
    *) echo "Usage: $0 [--signing-zip PATH] [--arch arm64|x64] [--skip-notarize] [--out-dmg PATH]" >&2; exit 2 ;;
  esac
done

TMPD="$(mktemp -d)"
chmod 700 "$TMPD"
KEYCHAIN_NAME="rokbot-signing-$$.keychain-db"
KEYCHAIN_PATH="$TMPD/$KEYCHAIN_NAME"
ORIG_KEYCHAINS=()

cleanup() {
  if [ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" >/dev/null 2>&1 || true
  fi
  security delete-keychain "$KEYCHAIN_PATH" >/dev/null 2>&1 || true
  rm -rf "$TMPD"
}
trap cleanup EXIT

while IFS= read -r line; do
  clean="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*"//' -e 's/"[[:space:]]*$//')"
  [ -n "$clean" ] && ORIG_KEYCHAINS+=("$clean")
done < <(security list-keychains -d user)

P12_PATH="$TMPD/dev.p12"
P12_PASS_FILE="$TMPD/p12-pass.txt"
API_KEY_PATH="$TMPD/AuthKey.p8"

if [ -n "${APPLE_CERTIFICATE:-}" ] && [ -n "${APPLE_CERTIFICATE_PASSWORD:-}" ]; then
  printf '%s' "$APPLE_CERTIFICATE" | base64 --decode > "$P12_PATH"
  printf '%s' "$APPLE_CERTIFICATE_PASSWORD" > "$P12_PASS_FILE"
  if [ -n "${APPLE_API_PRIVATE_KEY:-}" ]; then
    printf '%s' "$APPLE_API_PRIVATE_KEY" > "$API_KEY_PATH"
  fi
elif [ -f "$SIGNING_ZIP" ]; then
  unzip -p "$SIGNING_ZIP" 'BlankRun-AppleSigning/DeveloperID_Application_hongfaqiu.p12' > "$P12_PATH"
  unzip -p "$SIGNING_ZIP" 'BlankRun-AppleSigning/p12-password.txt' | tr -d '\r\n' > "$P12_PASS_FILE"
  unzip -p "$SIGNING_ZIP" 'BlankRun-AppleSigning/AuthKey_Q94W878YZC.p8' > "$API_KEY_PATH" 2>/dev/null || true
else
  echo "ERROR: No Apple signing credentials found (env or $SIGNING_ZIP)." >&2
  exit 1
fi
chmod 600 "$P12_PATH" "$P12_PASS_FILE"
[ -f "$API_KEY_PATH" ] && chmod 600 "$API_KEY_PATH"

KC_PASS="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32)"
security create-keychain -p "$KC_PASS" "$KEYCHAIN_PATH" >/dev/null
security set-keychain-settings -lut 21600 "$KEYCHAIN_PATH" >/dev/null
security unlock-keychain -p "$KC_PASS" "$KEYCHAIN_PATH" >/dev/null
# Import Apple intermediate CAs (Developer ID G2 & WWDR) so trust chain validates in ephemeral keychain
for ca in \
  "/Applications/Xcode.app/Contents/SharedFrameworks/DVTFoundation.framework/Versions/A/Resources/DeveloperIDCA-G2.cer" \
  "/Applications/Xcode.app/Contents/SharedFrameworks/DVTFoundation.framework/Versions/A/Resources/DeveloperIDCA.cer" \
  "/Applications/Xcode.app/Contents/SharedFrameworks/DVTFoundation.framework/Versions/A/Resources/AppleWWDRCAG6.cer"; do
  [ -f "$ca" ] && security import "$ca" -k "$KEYCHAIN_PATH" -T /usr/bin/codesign -T /usr/bin/security >/dev/null 2>&1 || true
done
P12_PASS="$(cat "$P12_PASS_FILE")"
security import "$P12_PATH" -k "$KEYCHAIN_PATH" -P "$P12_PASS" -f pkcs12 -T /usr/bin/codesign -T /usr/bin/security >/dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KC_PASS" "$KEYCHAIN_PATH" >/dev/null
unset P12_PASS KC_PASS
security list-keychains -d user -s "$KEYCHAIN_PATH" "${ORIG_KEYCHAINS[@]}" >/dev/null

IDENTITY="$(security find-identity -v -p codesigning "$KEYCHAIN_PATH" | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -n1)"
if [ -z "$IDENTITY" ]; then
  echo "ERROR: No Developer ID Application identity imported." >&2
  exit 1
fi
if [ -n "$TEAM_ID" ] && [[ "$IDENTITY" != *"($TEAM_ID)" ]]; then
  echo "ERROR: Signing identity '$IDENTITY' does not match team $TEAM_ID." >&2
  exit 1
fi
echo "Using signing identity: $IDENTITY"

cd "$DESKTOP_DIR" || exit 1
pnpm --filter @rokbot/desktop build || exit 1
rm -rf "$DESKTOP_DIR/release"

CSC_NAME="${IDENTITY#Developer ID Application: }" \
CSC_KEYCHAIN="$KEYCHAIN_PATH" \
pnpm exec electron-builder --config electron-builder.yml --mac dmg --"$ARCH" || exit 1

APP_BUNDLE="$(find "$DESKTOP_DIR/release" -maxdepth 3 -name "RokBot.app" | head -n1)"
DMG_PATH="$(find "$DESKTOP_DIR/release" -maxdepth 2 -name "*.dmg" | head -n1)"
if [ ! -d "$APP_BUNDLE" ] || [ ! -f "$DMG_PATH" ]; then
  echo "ERROR: Missing RokBot.app or DMG in $DESKTOP_DIR/release" >&2
  exit 1
fi

# Verify macOS bundle ships rokbot-tailcat when available and never leaks rokbot-tailcat.exe
BUNDLE_BIN_DIR="$APP_BUNDLE/Contents/Resources/app.asar.unpacked/assets/bin"
if [ -e "$BUNDLE_BIN_DIR/rokbot-tailcat.exe" ]; then
  echo "ERROR: Windows rokbot-tailcat.exe leaked into macOS RokBot.app!" >&2
  exit 1
fi
if [ "$ARCH" = "arm64" ] && { [ -n "${ROKBOT_TAILCAT_BIN:-}" ] || [ -f "$DESKTOP_DIR/build/tailcat-mac/rokbot-tailcat" ]; }; then
  if [ ! -s "$BUNDLE_BIN_DIR/rokbot-tailcat" ] || [ ! -x "$BUNDLE_BIN_DIR/rokbot-tailcat" ]; then
    echo "ERROR: macOS RokBot.app is missing executable rokbot-tailcat at $BUNDLE_BIN_DIR/rokbot-tailcat!" >&2
    exit 1
  fi
  echo "Verified: RokBot.app includes rokbot-tailcat"
fi

verify_dev_id() {
  local target="$1"
  local info
  info="$(codesign -dv --verbose=4 "$target" 2>&1)" || { echo "ERROR: $target is not signed." >&2; return 1; }
  printf '%s\n' "$info" | grep -q '^Authority=Developer ID Application:' || { echo "ERROR: $target lacks Developer ID Authority." >&2; return 1; }
  printf '%s\n' "$info" | grep -qx "TeamIdentifier=$TEAM_ID" || { echo "ERROR: $target lacks TeamIdentifier=$TEAM_ID." >&2; return 1; }
}

codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE" || exit 1
verify_dev_id "$APP_BUNDLE" || exit 1
echo "Verified Developer ID signature on RokBot.app (TeamIdentifier=$TEAM_ID)"

NOTARIZED=0
if [ "$SKIP_NOTARIZE" -eq 0 ] && [ -s "$API_KEY_PATH" ] && [ -n "$API_KEY_ID" ] && [ -n "$API_ISSUER" ]; then
  NOTARY_ZIP="$TMPD/RokBot-notary.zip"
  ditto -c -k --keepParent "$APP_BUNDLE" "$NOTARY_ZIP"
  echo "Submitting RokBot.app for Apple notarization (Key ID: $API_KEY_ID)..."
  SUBMIT_OUT="$(xcrun notarytool submit "$NOTARY_ZIP" --key "$API_KEY_PATH" --key-id "$API_KEY_ID" --issuer "$API_ISSUER" --wait --timeout 15m 2>&1)"
  SUBMIT_RC=$?
  printf '%s\n' "$SUBMIT_OUT"
  if [ "$SUBMIT_RC" -eq 0 ] && printf '%s\n' "$SUBMIT_OUT" | grep -q 'status: Accepted'; then
    echo "Notarization accepted; stapling RokBot.app..."
    xcrun stapler staple "$APP_BUNDLE" || exit 1
    xcrun stapler validate "$APP_BUNDLE" || exit 1
    codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE" || exit 1
    spctl --assess --type execute --verbose=4 "$APP_BUNDLE" || true

    # Restage DMG with the stapled app while preserving layout
    APP_CDHASH="$(codesign -dv --verbose=4 "$APP_BUNDLE" 2>&1 | sed -n 's/^CDHash=//p' | head -n1 | tr 'A-F' 'a-f')"
    WORK_MNT="$TMPD/mnt"
    mkdir -p "$WORK_MNT"
    hdiutil convert "$DMG_PATH" -format UDRW -o "$TMPD/rw.dmg" -quiet || exit 1
    SECTORS="$(hdiutil resize -limits "$TMPD/rw.dmg" | tail -n1 | awk '{print $2}')"
    hdiutil resize -sectors $((SECTORS + 40960)) "$TMPD/rw.dmg" >/dev/null || exit 1
    hdiutil attach "$TMPD/rw.dmg" -nobrowse -noautoopen -mountpoint "$WORK_MNT" -quiet || exit 1
    rm -rf "$WORK_MNT/RokBot.app"
    ditto "$APP_BUNDLE" "$WORK_MNT/RokBot.app"
    hdiutil detach "$WORK_MNT" -quiet || hdiutil detach "$WORK_MNT" -force -quiet || exit 1
    hdiutil convert "$TMPD/rw.dmg" -format UDZO -imagekey zlib-level=9 -o "$TMPD/out.dmg" -quiet || exit 1
    codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN_PATH" --timestamp "$TMPD/out.dmg" || exit 1
    mv -f "$TMPD/out.dmg" "$DMG_PATH"
    echo "Restaged and Developer ID signed DMG (CDHash=$APP_CDHASH)"
    NOTARIZED=1
  else
    echo "WARNING: Notarization did not complete/accept (exit=$SUBMIT_RC); keeping Developer ID signed app/DMG." >&2
    SUB_ID="$(printf '%s\n' "$SUBMIT_OUT" | sed -n 's/.*id: \([0-9a-f-]*\).*/\1/p' | head -n1)"
    if [ -n "$SUB_ID" ]; then
      xcrun notarytool log "$SUB_ID" --key "$API_KEY_PATH" --key-id "$API_KEY_ID" --issuer "$API_ISSUER" 2>&1 || true
    fi
  fi
fi

codesign --verify --strict --verbose=2 "$DMG_PATH" || exit 1
verify_dev_id "$DMG_PATH" || exit 1

mkdir -p "$(dirname "$OUT_DMG")"
cp -f "$DMG_PATH" "$OUT_DMG"
ditto -c -k --keepParent "$APP_BUNDLE" "$OUT_APP_ZIP"
echo "DONE: DMG=$OUT_DMG APP_ZIP=$OUT_APP_ZIP NOTARIZED=$NOTARIZED"
ls -lh "$OUT_DMG" "$OUT_APP_ZIP"
