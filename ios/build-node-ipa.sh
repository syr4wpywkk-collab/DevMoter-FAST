#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
: "${DEVMOTER_NODE_SDK_ARCHIVE:?Reviewed SDK ZIP required}"
: "${DEVMOTER_NODE_SDK_SHA256:?Reviewed SHA-256 required}"
: "${DEVMOTER_NODE_NOTICES:?Reviewed licenses required}"
mkdir -p build
WORK="$(mktemp -d "$ROOT/build/node-ipa.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
python3 scripts/stage-mobile-node.py ios --sdk "$DEVMOTER_NODE_SDK_ARCHIVE" --sha256 "$DEVMOTER_NODE_SDK_SHA256" --notices "$DEVMOTER_NODE_NOTICES" --output "$WORK/staged"
xcodegen generate --spec ios/project.yml --project ios
xcodebuild -project ios/DevMoter.xcodeproj -scheme DevMoter -configuration Release -sdk iphoneos -destination 'generic/platform=iOS' -derivedDataPath "$WORK/derived" CODE_SIGNING_ALLOWED=NO build
mkdir -p "$WORK/Payload"
cp -R "$WORK/derived/Build/Products/Release-iphoneos/DevMoter.app" "$WORK/Payload/"
APP="$WORK/Payload/DevMoter.app"
mkdir -p "$APP/Frameworks"
test ! -e "$APP/Frameworks/NodeMobile.framework"
cp -R "$WORK/staged/Frameworks/NodeMobile.framework" "$APP/Frameworks/"
cp -R "$WORK/staged/MobileNode" "$APP/"
BIN="$APP/Frameworks/NodeMobile.framework/NodeMobile"
xcrun lipo "$BIN" -verify_arch arm64
xcrun vtool -show-build "$BIN" | grep -Eq 'platform IOS$'
(cd "$WORK" && zip -q -r -X "$WORK/DevMoter-Node-Experimental.ipa" Payload)
unzip -tq "$WORK/DevMoter-Node-Experimental.ipa"
mv "$WORK/DevMoter-Node-Experimental.ipa" build/
(cd build && shasum -a 256 DevMoter-Node-Experimental.ipa > DevMoter-Node-Experimental.ipa.sha256)
echo "Unsigned experimental IPA: build/DevMoter-Node-Experimental.ipa"
echo "Runtime bundled only; execution and signing are not validated."
