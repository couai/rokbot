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
VALIDATE_FIRST="${ROKBOT_VALIDATE_FIRST:-0}"
PROFILE_PATH="${ROKBOT_IOS_PROFILE_PATH:-}"
PROFILE_UUID="${ROKBOT_IOS_PROFILE_UUID:-}"
WIDGET_PROFILE_PATH="${ROKBOT_IOS_WIDGET_PROFILE_PATH:-}"
WIDGET_PROFILE_UUID="${ROKBOT_IOS_WIDGET_PROFILE_UUID:-}"
WIDGET_BUNDLE_ID="${ROKBOT_IOS_WIDGET_BUNDLE_ID:-dev.rokbot.app.widgets}"
APP_GROUP="${ROKBOT_IOS_APP_GROUP:-group.dev.rokbot.app}"
SIGNING_IDENTITY="${ROKBOT_IOS_SIGNING_IDENTITY:-}"
KEYCHAIN_PATH="${ROKBOT_IOS_KEYCHAIN:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --signing-zip) SIGNING_ZIP="$2"; shift 2 ;;
    --bundle-id) BUNDLE_ID="$2"; shift 2 ;;
    --export-only) EXPORT_ONLY=1; shift ;;
    --validate-first) VALIDATE_FIRST=1; shift ;;
    --profile-path) PROFILE_PATH="$2"; shift 2 ;;
    --profile-uuid) PROFILE_UUID="$2"; shift 2 ;;
    --widget-profile-path) WIDGET_PROFILE_PATH="$2"; shift 2 ;;
    --widget-profile-uuid) WIDGET_PROFILE_UUID="$2"; shift 2 ;;
    --widget-bundle-id) WIDGET_BUNDLE_ID="$2"; shift 2 ;;
    --app-group) APP_GROUP="$2"; shift 2 ;;
    --signing-identity) SIGNING_IDENTITY="$2"; shift 2 ;;
    --keychain) KEYCHAIN_PATH="$2"; shift 2 ;;
    *)
      echo "Usage: $0 [--signing-zip PATH] [--bundle-id ID] [--export-only] [--validate-first] [--profile-path PATH] [--profile-uuid UUID] [--widget-profile-path PATH] [--widget-profile-uuid UUID] [--widget-bundle-id ID] [--app-group ID] [--signing-identity ID] [--keychain PATH]" >&2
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
  ARCHIVE_EXTRA=()
  if [ "$BUNDLE_ID" != "dev.rokbot.app" ]; then
    ARCHIVE_EXTRA+=(PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID")
  fi
  if ! xcodebuild archive \
    -project "$IOS_DIR/RokBot.xcodeproj" \
    -scheme RokBot \
    -configuration Release \
    -sdk iphoneos \
    -destination 'generic/platform=iOS' \
    -derivedDataPath "$DERIVED_DIR" \
    -archivePath "$ARCHIVE_PATH" \
    DEVELOPMENT_TEAM="$TEAM_ID" \
    ${ARCHIVE_EXTRA[@]+"${ARCHIVE_EXTRA[@]}"} \
    CODE_SIGN_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" >"$ARCHIVE_LOG" 2>&1; then
    tail -n 60 "$ARCHIVE_LOG" >&2
    exit 1
  fi
else
  echo "==> Archiving RokBot ($BUNDLE_ID, Team $TEAM_ID, automatic cloud signing)..."
  ARCHIVE_EXTRA=()
  if [ "$BUNDLE_ID" != "dev.rokbot.app" ]; then
    ARCHIVE_EXTRA+=(PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE_ID")
  fi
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
    ${ARCHIVE_EXTRA[@]+"${ARCHIVE_EXTRA[@]}"} >"$ARCHIVE_LOG" 2>&1; then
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
APP_ACTUAL_BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$INFO_PLIST" 2>/dev/null || echo "")"
if [ "$APP_ACTUAL_BUNDLE_ID" != "$BUNDLE_ID" ]; then
  echo "ERROR: Main app CFBundleIdentifier mismatch (expected '$BUNDLE_ID', got '$APP_ACTUAL_BUNDLE_ID')" >&2
  exit 1
fi
APP_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$INFO_PLIST" 2>/dev/null || echo "")"
APP_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$INFO_PLIST" 2>/dev/null || echo "")"
LIVE_ACT_VAL="$(/usr/libexec/PlistBuddy -c 'Print :NSSupportsLiveActivities' "$INFO_PLIST" 2>/dev/null || echo "")"
if [ "$LIVE_ACT_VAL" != "true" ]; then
  echo "ERROR: NSSupportsLiveActivities must be true (got: '$LIVE_ACT_VAL')" >&2
  exit 1
fi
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
WIDGET_APPEX="$ARCHIVE_APP/PlugIns/RokBotWidgetExtension.appex"
HAS_WIDGET_APPEX=0
if [ -d "$WIDGET_APPEX" ]; then
  HAS_WIDGET_APPEX=1
  WIDGET_PLIST="$WIDGET_APPEX/Info.plist"
  WIDGET_ACTUAL_BUNDLE_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$WIDGET_PLIST" 2>/dev/null || echo "")"
  WIDGET_VER="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$WIDGET_PLIST" 2>/dev/null || echo "")"
  WIDGET_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$WIDGET_PLIST" 2>/dev/null || echo "")"
  if [ "$WIDGET_ACTUAL_BUNDLE_ID" != "$WIDGET_BUNDLE_ID" ]; then
    echo "ERROR: Widget CFBundleIdentifier mismatch (expected '$WIDGET_BUNDLE_ID', got '$WIDGET_ACTUAL_BUNDLE_ID')" >&2
    exit 1
  fi
  if [ "$WIDGET_VER" != "$APP_VER" ] || [ "$WIDGET_BUILD" != "$APP_BUILD" ]; then
    echo "ERROR: Widget version/build ($WIDGET_VER / $WIDGET_BUILD) must match main app ($APP_VER / $APP_BUILD)" >&2
    exit 1
  fi
fi
echo "Compliance checks OK: bundle=$APP_ACTUAL_BUNDLE_ID ver=$APP_VER($APP_BUILD), NSSupportsLiveActivities=true, PrivacyInfo.xcprivacy=present, ITSAppUsesNonExemptEncryption=false, iPadOrientations=$IPAD_ORIENT_COUNT, widget_appex=$HAS_WIDGET_APPEX"

mkdir -p "$EXPORT_DIR"
if [ "$MANUAL_SIGN" -eq 1 ]; then
  if [ -n "$KEYCHAIN_PATH" ]; then
    ORIG_KCS=$(security list-keychains -d user | tr -d '"' | awk '{$1=$1;print}')
    # shellcheck disable=SC2086
    security list-keychains -d user -s "$KEYCHAIN_PATH" $ORIG_KCS
  fi

  PROFILE_HAS_APP_GROUP=0
  if [ -n "$APP_GROUP" ]; then
    if security cms -D -i "$PROFILE_PATH" 2>/dev/null | grep -q "<string>${APP_GROUP}</string>"; then
      PROFILE_HAS_APP_GROUP=1
    fi
  fi

  MAIN_GROUP_BLOCK=""
  if [ "$PROFILE_HAS_APP_GROUP" -eq 1 ]; then
    MAIN_GROUP_BLOCK="  <key>com.apple.security.application-groups</key>
  <array>
    <string>${APP_GROUP}</string>
  </array>"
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
${MAIN_GROUP_BLOCK}
  <key>com.apple.developer.team-identifier</key>
  <string>${TEAM_ID}</string>
  <key>get-task-allow</key>
  <false/>
</dict>
</plist>
EOF

  BASE_CODESIGN_ARGS=(--force --sign "$SIGNING_IDENTITY" --timestamp)
  if [ -n "$KEYCHAIN_PATH" ]; then
    BASE_CODESIGN_ARGS+=(--keychain "$KEYCHAIN_PATH")
  fi

  WIDGET_PROFILE_ENTRY=""
  if [ "$HAS_WIDGET_APPEX" -eq 1 ]; then
    if [ -z "$WIDGET_PROFILE_PATH" ] || [ -z "$WIDGET_PROFILE_UUID" ]; then
      echo "ERROR: Archived app contains RokBotWidgetExtension.appex; manual signing requires --widget-profile-path and --widget-profile-uuid." >&2
      exit 2
    fi
    if [ ! -f "$WIDGET_PROFILE_PATH" ]; then
      echo "ERROR: Widget provisioning profile not found at $WIDGET_PROFILE_PATH" >&2
      exit 1
    fi
    WIDGET_GROUP_BLOCK=""
    if [ -n "$APP_GROUP" ] && security cms -D -i "$WIDGET_PROFILE_PATH" 2>/dev/null | grep -q "<string>${APP_GROUP}</string>"; then
      WIDGET_GROUP_BLOCK="  <key>com.apple.security.application-groups</key>
  <array>
    <string>${APP_GROUP}</string>
  </array>"
    fi
    cat > "$TMPD/widget-entitlements.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>application-identifier</key>
  <string>${TEAM_ID}.${WIDGET_BUNDLE_ID}</string>
${WIDGET_GROUP_BLOCK}
  <key>com.apple.developer.team-identifier</key>
  <string>${TEAM_ID}</string>
  <key>get-task-allow</key>
  <false/>
</dict>
</plist>
EOF
    echo "==> Signing embedded RokBotWidgetExtension.appex ($WIDGET_BUNDLE_ID)..."
    cp -f "$WIDGET_PROFILE_PATH" "$WIDGET_APPEX/embedded.mobileprovision"
    codesign "${BASE_CODESIGN_ARGS[@]}" --entitlements "$TMPD/widget-entitlements.plist" "$WIDGET_APPEX"
    WIDGET_PROFILE_ENTRY="    <key>${WIDGET_BUNDLE_ID}</key>
    <string>${WIDGET_PROFILE_UUID}</string>"
  fi

  cp -f "$PROFILE_PATH" "$ARCHIVE_APP/embedded.mobileprovision"
  codesign "${BASE_CODESIGN_ARGS[@]}" --entitlements "$TMPD/entitlements.plist" "$ARCHIVE_APP"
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
${WIDGET_PROFILE_ENTRY}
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
    if [ "$VALIDATE_FIRST" = "1" ]; then
      echo "==> Validating IPA with altool..."
      API_PRIVATE_KEYS_DIR="$TMPD/private_keys" xcrun altool --validate-app \
        -f "$OUT_PATH" \
        -t ios \
        --apiKey "$API_KEY_ID" \
        --apiIssuer "$API_ISSUER"
    else
      echo "==> Skipping standalone altool --validate-app (single-pass upload; pass --validate-first to enable)."
    fi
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
