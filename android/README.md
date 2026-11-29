# DevMoter FAST for Android (experimental)

Android 8.0 (API 26) or newer. This is a native Java client (no WebView) that talks directly to the JSON API of a DevMoter FAST server on your PC, matching the native iOS client. Node.js, OpenCode, browsers and agent execution stay on the PC; nothing of the server is bundled. HTTPS only with system-trusted certificates; every request carries the server's own Origin and mutations carry an operation ID.

Pairing is QR-only: run `devmoter connect --origin https://<PC>.<tailnet>.ts.net` on the PC, scan the QR from the home screen, confirm the host, then type the 6-digit code shown on the phone into the PC terminal (5 minute window). Paired cookies are stored per PC, encrypted with an Android Keystore AES-GCM key (device-bound, never backed up). Several PCs can be saved; long-press one on the home screen to delete it and its cache.

Screens: Sessions (chat with Markdown, prompt, stop, permission and question replies, swipe or 前/次 to switch sessions, per-session drafts), Terminal (WebSocket with resume-after-seq and exponential reconnect, VT emulator with alternate screen for vim/top/less, pinch zoom, Esc/Tab/Ctrl/arrow key bar, tmux-kept sessions), Agents (approve/decline/stop), PC (health, projects, file browser, code viewer with syntax colors; Markdown files editable with preview). Completions, failures and approvals raise local notifications (Android 13+ asks for permission) and haptics; a JobScheduler job checks every ~15 minutes in the background. Responses are cached in SQLite (no-backup storage) and shown with an offline note when the PC is unreachable.

Not ported from iOS: Liquid Glass (iOS-only design), screenshot OCR (no on-device OCR in the Android framework without Google Play services).

## Build

Use JDK 17, Android SDK platform 35, build-tools 35.0.0, and zip. Install SDK components using sdkmanager, then run:

    bash android/build-apk.sh

Output: android/build/DevMoter-FAST.apk and DevMoter-FAST.apk.sha256. Local builds use the Android debug keystore unless a custom keystore and signing environment variables are supplied. Never commit signing keys or passwords.

## Persistent release signing

Android only updates an installed app when the new APK has the same signing key, so CI signs with one long-lived release key (RSA 4096, valid 30 years). Create it once on your own machine with `gh` signed in:

    bash scripts/android-signing-key.sh

This stores `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD` and `ANDROID_KEY_ALIAS` as repository secrets and the certificate fingerprint as the `ANDROID_SIGNING_CERT_SHA256` variable. Back up the keystore and its password offline; losing them means installed APKs cannot be updated in place.

`build-apk.sh` moves the secrets into unexported shell variables at start, so build tools never inherit them; it writes the keystore to the private build directory only for the `apksigner` call, passes the password only to that process, then clears the variables and deletes the keystore. The build fails if the signing certificate does not match the fingerprint. Only builds of `main` (push or manual run) receive the release key; other branches and pull requests stay debug-signed. Without the secrets, builds fall back to an ephemeral debug key with a warning.

GitHub Actions: Android APK → successful run → Artifacts → DevMoter-FAST-Android-APK. Extract the ZIP and install the APK on an Android test device.

## Limits and QA

Existing server authentication applies through the mobile-login pairing only. Real-device verification is still needed for: camera QR scanning, IME behaviour in the terminal, notifications/background jobs under battery optimisation, and actual Tailscale access. Use non-sensitive test data. APK signing and package metadata are checked by the build script; this is not an end-to-end test.

QR scanning uses ZXing Core 3.5.4 (Apache-2.0), compiled from pinned upstream commit `f651b0a0375676e47144f73397dddff8868b0e4c`. License and NOTICE are included in the APK. Camera permission is requested only for scanning. A scanned link requires explicit host confirmation and PC-side approval of the 6-digit code; the QR token is never stored.
