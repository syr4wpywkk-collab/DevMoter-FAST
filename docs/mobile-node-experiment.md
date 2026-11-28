# Experimental Node.js mobile packaging (phase 1)

Opt-in packaging only: Android arm64 libnode.so and libc++_shared.so; iOS
physical arm64 NodeMobile.framework. No runtime startup, server.mjs, local
listener or offline agents. Existing remote clients and release builds are
unchanged. No SDK is automatically downloaded or committed.

Use an independently reviewed and fully patched Node >=22 mobile SDK with
a trusted SHA-256 and all redistribution notices. A candidate investigated:
https://github.com/fogtape/nodejs-mobile/releases/tag/v24.22.1-0 (third-party
prerelease, NOT approved; newer upstream security patches must be checked).
Matching digests prove integrity, not security. Supply complete applicable
Node/V8/OpenSSL/ICU/mobile patch and NDK notices. Android ZIP layout:
bin/arm64-v8a/libnode.so. iOS: NodeMobile.xcframework/Info.plist.

## Android
Set DEVMOTER_NODE_SDK_ARCHIVE, DEVMOTER_NODE_SDK_SHA256,
DEVMOTER_NODE_NOTICES, DEVMOTER_NODE_ANDROID_LIBCXX and
DEVMOTER_NODE_ANDROID_LIBCXX_SHA256 to reviewed absolute paths/digests.
Run bash android/build-apk.sh. Output:
android/build/DevMoter-Node-Experimental.apk and checksum. Release/custom
signing is refused; test installation may conflict with a production app
of the same package ID and different signature. ARM64 only.

## iOS
On macOS with Xcode and XcodeGen, set DEVMOTER_NODE_SDK_ARCHIVE,
DEVMOTER_NODE_SDK_SHA256 and DEVMOTER_NODE_NOTICES to reviewed absolute
paths/digest; run bash ios/build-node-ipa.sh.
Output: build/DevMoter-Node-Experimental.ipa and checksum. Unsigned; both
app and nested framework need valid signing. AltStore compatibility untested.

## Tests and release blockers
python3 -m unittest discover -s test -p 'test_mobile_node_staging.py'
Synthetic test fixtures only. SDK provenance, license review, real APK/IPA
builds, native dependency compatibility, Android 16 KB ELF alignment,
device signing and physical-device tests remain required.

Phase 2: explicit native JNI / Objective-C++ runtime lifecycle and in-process
probe; isolate portable local functionality from node-pty, CLI subprocesses,
filesystem and background lifecycle. No untrusted-code bridge, no weakening
of HTTPS, no loopback listener without authorization. Separate experimental
CI artifacts after review. No DNS, server, or production deployment changes.
