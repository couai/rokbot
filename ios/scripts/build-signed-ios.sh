#!/usr/bin/env bash
# Sign and package RokBot for iphoneos using Team 33R6USA42W & App Store Connect API (.p8).
# 1) When iOS devices are registered on Team 33R6USA42W, uses automatic provisioning + xcodebuild -exportArchive.
# 2) When Team 33R6USA42W has 0 registered devices, builds an iphoneos Release archive and signs
#    RokBot.app with "Apple Development: Created via API (Q94W878YZC)" (TeamIdentifier=33R6USA42W)
#    and packages a dev-signed .ipa into dist/RokBot-ios-v0.1.32-devsigned.ipa.
# Never prints private key material.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$IOS_DIR/.." && pwd)"
DEFAULT_ZIP="/Users/hongfaqiu/Downloads/BlankRun-AppleSigning.zip"
SIGNING_ZIP="${ROKBOT_APPLE_SIGNING_ZIP:-$DEFAULT_ZIP}"
TEAM_ID="${APPLE_TEAM_ID:-33R6USA42W}"
API_KEY_ID="${APPLE_API_KEY:-Q94W878YZC}"
API_ISSUER="${APPLE_API_ISSUER:-79acf4f0-670c-4152-a7cd-9467e671b1c9}"
BUNDLE_ID="${ROKBOT_IOS_BUNDLE_ID:-dev.rokbot.app}"
FALLBACK_BUNDLE_ID="${ROKBOT_IOS_FALLBACK_BUNDLE_ID:-com.hongfaqiu.rokbot}"
OUT_IPA="${ROKBOT_IOS_OUT_IPA:-$ROOT_DIR/dist/RokBot-ios-v0.1.32-signed.ipa}"
OUT_DEVSIGNED_IPA="${ROKBOT_IOS_OUT_DEVSIGNED_IPA:-$ROOT_DIR/dist/RokBot-ios-v0.1.32-devsigned.ipa}"

while [ $# -gt 0 ]; do
  case "$1" in
    --signing-zip) SIGNING_ZIP="$2"; shift 2 ;;
    --bundle-id) BUNDLE_ID="$2"; shift 2 ;;
    --out-ipa) OUT_IPA="$2"; shift 2 ;;
    *) echo "Usage: $0 [--signing-zip PATH] [--bundle-id ID] [--out-ipa PATH]" >&2; exit 2 ;;
  esac
done

TMPD="$(mktemp -d)"
chmod 700 "$TMPD"
trap 'rm -rf "$TMPD"' EXIT

API_KEY_PATH="$TMPD/AuthKey_${API_KEY_ID}.p8"
if [ -n "${APPLE_API_PRIVATE_KEY:-}" ]; then
  printf '%s' "$APPLE_API_PRIVATE_KEY" > "$API_KEY_PATH"
elif [ -f "$SIGNING_ZIP" ]; then
  unzip -p "$SIGNING_ZIP" "BlankRun-AppleSigning/AuthKey_${API_KEY_ID}.p8" > "$API_KEY_PATH"
else
  echo "ERROR: Missing App Store Connect API key (env or $SIGNING_ZIP)." >&2
  exit 1
fi
chmod 600 "$API_KEY_PATH"

ARCHIVE_PATH="$TMPD/RokBot.xcarchive"
EXPORT_DIR="$TMPD/export"
PLIST_PATH="$TMPD/ExportOptions.plist"
DERIVED_DIR="$TMPD/derived"
ARCHIVE_LOG="$TMPD/archive.log"

USED_BUNDLE_ID="$BUNDLE_ID"
PROVISIONED=0

try_auto_archive() {
  local bid="$1"
  local extra_args=()
  if [ "$bid" != "dev.rokbot.app" ]; then
    extra_args+=(PRODUCT_BUNDLE_IDENTIFIER="$bid")
  fi
  rm -rf "$ARCHIVE_PATH" "$DERIVED_DIR"
  xcodebuild archive \
    -project "$IOS_DIR/RokBot.xcodeproj" \
    -scheme RokBot \
    -configuration Release \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$DERIVED_DIR" \
    -archivePath "$ARCHIVE_PATH" \
    -allowProvisioningUpdates \
    -authenticationKeyPath "$API_KEY_PATH" \
    -authenticationKeyID "$API_KEY_ID" \
    -authenticationKeyIssuerID "$API_ISSUER" \
    DEVELOPMENT_TEAM="$TEAM_ID" \
    ${extra_args[@]+"${extra_args[@]}"} >"$ARCHIVE_LOG" 2>&1
}

if try_auto_archive "$USED_BUNDLE_ID"; then
  PROVISIONED=1
  tail -n 15 "$ARCHIVE_LOG"
elif grep -qiE "bundle identifier.*not available|registered to another|cannot be registered" "$ARCHIVE_LOG"; then
  USED_BUNDLE_ID="$FALLBACK_BUNDLE_ID"
  if try_auto_archive "$USED_BUNDLE_ID"; then
    PROVISIONED=1
    tail -n 15 "$ARCHIVE_LOG"
  fi
fi

if [ "$PROVISIONED" -eq 1 ]; then
  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>development</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>stripSwiftSymbols</key>
  <true/>
</dict>
</plist>
EOF
  rm -rf "$EXPORT_DIR"
  xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportOptionsPlist "$PLIST_PATH" \
    -exportPath "$EXPORT_DIR" \
    -allowProvisioningUpdates \
    -authenticationKeyPath "$API_KEY_PATH" \
    -authenticationKeyID "$API_KEY_ID" \
    -authenticationKeyIssuerID "$API_ISSUER" >"$TMPD/export.log" 2>&1 || {
      cat "$TMPD/export.log"
      exit 1
    }
  BUILT_IPA="$(find "$EXPORT_DIR" -maxdepth 2 -name "*.ipa" | head -n1)"
  mkdir -p "$(dirname "$OUT_IPA")"
  cp -f "$BUILT_IPA" "$OUT_IPA"
  TARGET_IPA="$OUT_IPA"
else
  cat "$ARCHIVE_LOG" | tail -n 20
  echo "NOTE: Team $TEAM_ID has 0 registered iOS devices; producing Release iphoneos archive signed with Team $TEAM_ID Apple Development identity."
  rm -rf "$ARCHIVE_PATH" "$DERIVED_DIR"
  FALLBACK_EXTRA=()
  if [ "$USED_BUNDLE_ID" != "dev.rokbot.app" ]; then
    FALLBACK_EXTRA+=(PRODUCT_BUNDLE_IDENTIFIER="$USED_BUNDLE_ID")
  fi
  xcodebuild archive \
    -project "$IOS_DIR/RokBot.xcodeproj" \
    -scheme RokBot \
    -configuration Release \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$DERIVED_DIR" \
    -archivePath "$ARCHIVE_PATH" \
    ${FALLBACK_EXTRA[@]+"${FALLBACK_EXTRA[@]}"} \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" >"$ARCHIVE_LOG" 2>&1 || {
      cat "$ARCHIVE_LOG"
      exit 1
    }
  tail -n 10 "$ARCHIVE_LOG"

  DEV_IDENTITY="$(security find-identity -v -p codesigning | sed -n 's/.*"\(Apple Development: [^"]*\)".*/\1/p' | head -n1)"
  if [ -z "$DEV_IDENTITY" ]; then
    echo "ERROR: No valid Apple Development identity in keychain for Team $TEAM_ID." >&2
    exit 1
  fi
  echo "Signing archived RokBot.app with: $DEV_IDENTITY"
  ARCHIVE_APP="$ARCHIVE_PATH/Products/Applications/RokBot.app"
  if [ ! -d "$ARCHIVE_APP" ]; then
    echo "ERROR: Archived .app not found at $ARCHIVE_APP" >&2
    exit 1
  fi
  codesign --force --deep --sign "$DEV_IDENTITY" --timestamp=none "$ARCHIVE_APP" || exit 1

  mkdir -p "$TMPD/Payload" "$(dirname "$OUT_DEVSIGNED_IPA")"
  ditto "$ARCHIVE_APP" "$TMPD/Payload/RokBot.app"
  (cd "$TMPD" && zip -qry "$OUT_DEVSIGNED_IPA" Payload) || exit 1
  TARGET_IPA="$OUT_DEVSIGNED_IPA"
fi

UNZIP_APP="$TMPD/unzip_check"
unzip -q "$TARGET_IPA" -d "$UNZIP_APP"
INNER_APP="$(find "$UNZIP_APP/Payload" -maxdepth 2 -name "*.app" | head -n1)"
SIGN_INFO="$(codesign -dv --verbose=4 "$INNER_APP" 2>&1)"
printf '%s\n' "$SIGN_INFO" | grep -E "Authority=|TeamIdentifier=|Identifier=|Signature"
if [ "$TEAM_ID" != "$(printf '%s\n' "$SIGN_INFO" | sed -n 's/^TeamIdentifier=//p' | head -n1)" ]; then
  echo "ERROR: Signed app TeamIdentifier does not match $TEAM_ID" >&2
  exit 1
fi
codesign --verify --deep --strict "$INNER_APP" || exit 1
echo "DONE: IPA=$TARGET_IPA BUNDLE_ID=$USED_BUNDLE_ID TEAM=$TEAM_ID PROVISIONED=$PROVISIONED"
ls -lh "$TARGET_IPA"
