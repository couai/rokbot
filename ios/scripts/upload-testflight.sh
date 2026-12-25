#!/usr/bin/env bash
# Archive, sign for App Store Connect, and upload RokBot iOS to TestFlight.
# Supports automatic cloud signing (when the API key has Distribution access)
# as well as manual Apple Distribution signing + `xcrun altool` fallback.
# Never prints private key material.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$IOS_DIR/.." && pwd)"
DEFAULT_ZIP="/Users/hongfaqiu/Downloads/BlankRun-AppleSigning.zip"
SIGNING_ZIP="${ROKBOT_APPLE_SIGNING_ZIP:-$DEFAULT_ZIP}"
TEAM_ID="${APPLE_TEAM_ID:-33R6USA42W}"
API_KEY_ID="${APPLE_API_KEY:-Q94W878YZC}"
API_ISSUER="${APPLE_API_ISSUER:-79acf4f0-670c-4152-a7cd-9467e671b1c9}"
BUNDLE_ID="${ROKBOT_IOS_BUNDLE_ID:-dev.rokbot.app}"
EXPORT_ONLY="${ROKBOT_EXPORT_ONLY:-0}"
PROFILE_PATH="${ROKBOT_IOS_PROFILE_PATH:-}"
PROFILE_UUID="${ROKBOT_IOS_PROFILE_UUID:-}"
SIGNING_IDENTITY="${ROKBOT_IOS_SIGNING_IDENTITY:-}"
KEYCHAIN_PATH="${ROKBOT_IOS_KEYCHAIN:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --signing-zip) SIGNING_ZIP="$2"; shift 2 ;;
    --bundle-id) BUNDLE_ID="$2"; shift 2 ;;
    --export-only) EXPORT_ONLY=1; shift ;;
    --profile-path) PROFILE_PATH="$2"; shift 2 ;;
    --profile-uuid) PROFILE_UUID="$2"; shift 2 ;;
    --signing-identity) SIGNING_IDENTITY="$2"; shift 2 ;;
    --keychain) KEYCHAIN_PATH="$2"; shift 2 ;;
    *)
      echo "Usage: $0 [--signing-zip PATH] [--bundle-id ID] [--export-only] [--profile-path PATH] [--profile-uuid UUID] [--signing-identity ID] [--keychain PATH]" >&2
      exit 2
      ;;
  esac
done

TMPD="$(mktemp -d)"
chmod 700 "$TMPD"
ORIG_KCS=""
cleanup() {
  if [ -n "$ORIG_KCS" ]; then
    # shellcheck disable=SC2086
    security list-keychains -d user -s $ORIG_KCS 2>/dev/null || true
  fi
  rm -rf "$TMPD"
}
trap cleanup EXIT

mkdir -p "$TMPD/private_keys"
API_KEY_PATH="$TMPD/private_keys/AuthKey_${API_KEY_ID}.p8"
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
EXPORT_LOG="$TMPD/export.log"

MANUAL_SIGN=0
if [ -n "$PROFILE_PATH" ] || [ -n "$PROFILE_UUID" ] || [ -n "$SIGNING_IDENTITY" ]; then
  MANUAL_SIGN=1
  if [ -z "$PROFILE_PATH" ] || [ -z "$PROFILE_UUID" ] || [ -z "$SIGNING_IDENTITY" ]; then
    echo "ERROR: Manual signing requires --profile-path, --profile-uuid, and --signing-identity." >&2
    exit 2
  fi
  if [ ! -f "$PROFILE_PATH" ]; then
    echo "ERROR: Provisioning profile not found at $PROFILE_PATH" >&2
    exit 1
  fi
fi

if [ "$MANUAL_SIGN" -eq 1 ]; then
  echo "==> Archiving RokBot ($BUNDLE_ID, Team $TEAM_ID, manual App Store signing)..."
  if ! xcodebuild archive \
    -project "$IOS_DIR/RokBot.xcodeproj" \
    -scheme RokBot \
    -configuration Release \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$DERIVED_DIR" \
    -archivePath "$ARCHIVE_PATH" \
    DEVELOPMENT_TEAM="$TEAM_ID" \
    PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID" \
    CODE_SIGN_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" >"$ARCHIVE_LOG" 2>&1; then
    tail -n 60 "$ARCHIVE_LOG" >&2
    exit 1
  fi
else
  echo "==> Archiving RokBot ($BUNDLE_ID, Team $TEAM_ID, automatic cloud signing)..."
  if ! xcodebuild archive \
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
    PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID" >"$ARCHIVE_LOG" 2>&1; then
    tail -n 60 "$ARCHIVE_LOG" >&2
    exit 1
  fi
fi
tail -n 15 "$ARCHIVE_LOG"

ARCHIVE_APP="$ARCHIVE_PATH/Products/Applications/RokBot.app"
if [ ! -d "$ARCHIVE_APP" ]; then
  echo "ERROR: Archived .app not found at $ARCHIVE_APP" >&2
  exit 1
fi

echo "==> Verifying App Store / TestFlight compliance inside archived app..."
test -f "$ARCHIVE_APP/PrivacyInfo.xcprivacy" || { echo "ERROR: Missing PrivacyInfo.xcprivacy in archived app" >&2; exit 1; }
INFO_PLIST="$ARCHIVE_APP/Info.plist"
ENC_VAL="$(/usr/libexec/PlistBuddy -c 'Print :ITSAppUsesNonExemptEncryption' "$INFO_PLIST" 2>/dev/null || echo "")"
if [ "$ENC_VAL" != "false" ]; then
  echo "ERROR: ITSAppUsesNonExemptEncryption must be false (got: '$ENC_VAL')" >&2
  exit 1
fi
IPAD_ORIENT_COUNT="$(/usr/libexec/PlistBuddy -c 'Print :UISupportedInterfaceOrientations~ipad' "$INFO_PLIST" 2>/dev/null | grep -c 'UIInterfaceOrientation' || echo 0)"
if [ "$IPAD_ORIENT_COUNT" -lt 4 ]; then
  echo "ERROR: UISupportedInterfaceOrientations~ipad must have 4 orientations (got: $IPAD_ORIENT_COUNT)" >&2
  exit 1
fi
echo "Compliance checks OK: PrivacyInfo.xcprivacy=present, ITSAppUsesNonExemptEncryption=false, iPadOrientations=$IPAD_ORIENT_COUNT"

mkdir -p "$EXPORT_DIR"
if [ "$MANUAL_SIGN" -eq 1 ]; then
  if [ -n "$KEYCHAIN_PATH" ]; then
    ORIG_KCS=$(security list-keychains -d user | tr -d '"' | awk '{$1=$1;print}')
    # shellcheck disable=SC2086
    security list-keychains -d user -s "$KEYCHAIN_PATH" $ORIG_KCS
  fi

  cat > "$TMPD/entitlements.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>application-identifier</key>
  <string>${TEAM_ID}.${BUNDLE_ID}</string>
  <key>aps-environment</key>
  <string>production</string>
  <key>com.apple.developer.team-identifier</key>
  <string>${TEAM_ID}</string>
  <key>get-task-allow</key>
  <false/>
</dict>
</plist>
EOF

  cp -f "$PROFILE_PATH" "$ARCHIVE_APP/embedded.mobileprovision"
  CODESIGN_ARGS=(--force --sign "$SIGNING_IDENTITY" --entitlements "$TMPD/entitlements.plist" --timestamp)
  if [ -n "$KEYCHAIN_PATH" ]; then
    CODESIGN_ARGS+=(--keychain "$KEYCHAIN_PATH")
  fi
  codesign "${CODESIGN_ARGS[@]}" "$ARCHIVE_APP"
  codesign --verify --deep --strict "$ARCHIVE_APP"

  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>export</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>signingStyle</key>
  <string>manual</string>
  <key>signingCertificate</key>
  <string>Apple Distribution</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>${BUNDLE_ID}</key>
    <string>${PROFILE_UUID}</string>
  </dict>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>uploadSymbols</key>
  <true/>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
</dict>
</plist>
EOF

  echo "==> Running xcodebuild -exportArchive (manual export)..."
  if ! xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportOptionsPlist "$PLIST_PATH" \
    -exportPath "$EXPORT_DIR" >"$EXPORT_LOG" 2>&1; then
    tail -n 80 "$EXPORT_LOG" >&2
    exit 1
  fi
  tail -n 20 "$EXPORT_LOG"

  BUILT_IPA="$(find "$EXPORT_DIR" -maxdepth 2 -name "*.ipa" | head -n 1 || true)"
  if [ -z "$BUILT_IPA" ] || [ ! -f "$BUILT_IPA" ]; then
    echo "ERROR: Exported IPA not found in $EXPORT_DIR" >&2
    exit 1
  fi
  OUT_PATH="$ROOT_DIR/dist/RokBot-ios-appstore.ipa"
  mkdir -p "$ROOT_DIR/dist"
  cp -f "$BUILT_IPA" "$OUT_PATH"
  echo "EXPORTED_IPA=$OUT_PATH"
  ls -lh "$OUT_PATH"

  if [ "$EXPORT_ONLY" != "1" ]; then
    echo "==> Validating IPA with altool..."
    API_PRIVATE_KEYS_DIR="$TMPD/private_keys" xcrun altool --validate-app \
      -f "$OUT_PATH" \
      -t ios \
      --apiKey "$API_KEY_ID" \
      --apiIssuer "$API_ISSUER"
    echo "==> Uploading IPA to TestFlight with altool..."
    API_PRIVATE_KEYS_DIR="$TMPD/private_keys" xcrun altool --upload-app \
      -f "$OUT_PATH" \
      -t ios \
      --apiKey "$API_KEY_ID" \
      --apiIssuer "$API_ISSUER"
  fi
else
  DEST="upload"
  if [ "$EXPORT_ONLY" = "1" ]; then
    DEST="export"
  fi

  cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>${DEST}</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>uploadSymbols</key>
  <true/>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
</dict>
</plist>
EOF

  echo "==> Running xcodebuild -exportArchive (destination=$DEST)..."
  if ! xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportOptionsPlist "$PLIST_PATH" \
    -exportPath "$EXPORT_DIR" \
    -allowProvisioningUpdates \
    -authenticationKeyPath "$API_KEY_PATH" \
    -authenticationKeyID "$API_KEY_ID" \
    -authenticationKeyIssuerID "$API_ISSUER" >"$EXPORT_LOG" 2>&1; then
    tail -n 80 "$EXPORT_LOG" >&2
    exit 1
  fi
  tail -n 30 "$EXPORT_LOG"

  if [ "$EXPORT_ONLY" = "1" ]; then
    BUILT_IPA="$(find "$EXPORT_DIR" -maxdepth 2 -name "*.ipa" | head -n 1 || true)"
    if [ -n "$BUILT_IPA" ]; then
      OUT_PATH="$ROOT_DIR/dist/RokBot-ios-appstore.ipa"
      mkdir -p "$ROOT_DIR/dist"
      cp -f "$BUILT_IPA" "$OUT_PATH"
      echo "EXPORTED_IPA=$OUT_PATH"
      ls -lh "$OUT_PATH"
    fi
  fi
fi

echo "DONE: TestFlight archive/export completed (bundle=$BUNDLE_ID, manual=$MANUAL_SIGN, export_only=$EXPORT_ONLY)."
