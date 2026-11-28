# Mobile connection QR pairing (stage 1)

Sign in to the private HTTPS DevMoter server on a trusted browser. Settings → Trusted devices → issue pairing code displays a locally generated QR code and a copyable connection link. The QR contains an HTTPS origin and a 256-bit one-time token in the fragment (not the HTTP query). Open it on an already signed-in browser or paste the link into the Trusted devices form and confirm registration. If not signed in, complete existing owner authentication and reopen the link. Existing Passkey requirements and same-origin mutation checks still apply. This is a device trust enrollment flow, **not** an owner login substitute.

The server stores only the SHA-256 digest of the QR token in its in-memory pairing record, bound to the issuing HTTPS origin. QR and six-digit fallback consume the same record, expire in five minutes, and retain existing issuer permissions and claim rate limits. No external QR service is used. Avoid sharing screenshots or links while active. QR generation is disabled on HTTP; six-digit fallback remains available. Native camera scanning, in-app connection profile import, and an independently reviewed owner-login handoff are follow-up work.

## Native clients (stage 2)

iOS uses VisionKit (supported devices) and Android uses a local ZXing camera scanner. Both can accept a pasted connection link if camera access is unavailable. Confirm the displayed HTTPS server, sign in normally, then press the native Continue pairing control to open the pairing link on the same origin. Confirm the existing trusted-device registration in the web UI. The native apps retain the pending link in memory only and enforce a local five-minute maximum; server expiry remains authoritative. A QR is not owner login. Android's existing cross-origin navigation policy may limit OAuth sign-in; use supported existing login methods. Physical device scanning is not yet verified.

## Terminal QR issuance

From the DevMoter host, run:

```sh
npm run cli -- pair --origin https://your-host.example.ts.net
```

The CLI defaults to the loopback API and uses existing CLI owner credentials. The HTTPS origin must match the server's configured `DEVMOTER_PUBLIC_ORIGIN` (or set that environment variable for the CLI too). It does not change server configuration. For an explicitly selected HTTPS API, use `--url https://your-host.example.ts.net` and the existing owner password-file option; the server may also require an existing trusted device token via `--device-token-file <private-file>`. The server's normal authorization, passkey requirements, origin checks, expiry and consumption rules remain unchanged. If the server requires a passkey session or the API rejects the caller, use the trusted browser's QR flow instead; the CLI does not bypass these checks.

Scan the terminal QR using the native app, confirm the HTTPS server, sign in normally, continue pairing and confirm trusted-device registration. Use an interactive terminal with sufficient width and a font that supports half-block characters; do not record or share the terminal. No raw pairing link is printed and output redirection is refused. The QR itself is a short-lived secret. Physical-device scanning remains to be tested.

## Host-approved mobile sign-in (stage 3)

Use `npm run cli -- connect --url http://127.0.0.1:8788 --origin https://your-host.example.ts.net` on the actual server host (replace the port with the running API port). A correctly configured HTTPS public origin and a loopback-only server bind are required. The new command never sends the owner password to a remote API. Scan the QR in the updated app, confirm the host, press the connection request button, then type the code shown on the phone into the host terminal. The existing `pair` command, settings QR and six-digit device enrollment remain trust-only. They cannot issue owner sessions.

The new flow has distinct QR and claim secrets (256 bits each, hashes in memory), one request per QR, a five-minute deadline, host-only authenticated approval, bounded registry and remote rate limits. Only after approval does the server issue both the existing owner session cookie and device cookie. A paired-device session is bound to the registered device, and device revocation invalidates that session. A required passkey policy disables the new login flow; normal sign-in remains available. The public endpoints do not accept an existing trust-only QR or six-digit enrollment code. Both apps need updated builds; a browser can also open the new QR. Do not share a QR or approve a code not displayed by your own phone. No deployment or physical-device verification is implied by this change.
