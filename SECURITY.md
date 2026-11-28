# Security Policy

DevMoter FAST is currently **alpha software**. Security review is ongoing, and the project should be deployed as a single-user private-host tool.

## Supported versions

Security fixes target the latest commit on `main` and the latest published release, when releases are available.

## Security boundary

DevMoter FAST is designed for a **single-user private host** and a **trusted/private network**.

Current protections include:

- DevMoter binds to `127.0.0.1` by default.
- DevMoter APIs require the single owner's shared session or compatible HTTP Basic authentication. Passkey, linked GitHub/Google/Microsoft credentials, and local recovery issue the same owner session. `DEVMOTER_AUTH_PASSWORD` must be at least 16 characters or the server fails closed.
- Owner sessions persist token hashes only, remain host-bound and expire; logout and revocation remove their records. Passkey ceremonies and GitHub login flows have bounded pending state, including in-flight GitHub starts. These bounds are not a general request rate limiter.
- The normal launcher generates a strong DevMoter password and stores it at `~/.config/opencode-pocket/devmoter-auth-password` with owner-only permissions.
- State-changing HTTP requests require an exact same-origin `Origin` header. This reduces cross-site request forgery risk for the browser-based control surface.
- API JSON responses use `Cache-Control: no-store`. OpenCode proxy responses are also forced to `no-store` except live SSE streams, which use `no-cache, no-transform`.
- Configured DevMoter/OpenCode passwords are redacted from JSON error output and top-level server error logs.
- OpenCode remains on localhost and its credentials stay server-side.
- Codex app-server is accessed over local stdio and Codex RPC methods are allowlisted.
- Project paths and Markdown writes remain constrained to registered project roots.

The DevMoter login is an **access boundary**, not a multi-user authorization model. After authentication, the client can control coding agents with the permissions granted to those agents.

## Recommended remote-access model

Keep DevMoter bound to localhost and put an HTTPS private-network proxy in front of it, such as Tailscale Serve:

First inspect the current Tailscale Serve configuration. **Do not reset it:**
that would delete unrelated Serve settings on the same machine.

```bash
tailscale serve status
tailscale serve get-config --all
```

If there are no conflicting Serve/Funnel routes, explicitly configure a private
Serve mapping for DevMoter after reviewing the host's current setup:

```bash
tailscale serve --bg http://127.0.0.1:8787
tailscale serve status --json
```

The exact URL must come from the reported running configuration; never guess
it, and never enable Funnel by default. If an existing route conflicts, stop
and resolve the conflict with the owner instead of resetting Serve.

Do not send the DevMoter Basic-auth password over cleartext HTTP on an untrusted network.

If a reverse proxy changes the externally visible scheme or host and its forwarded headers do not preserve that origin, set:

```text
DEVMOTER_PUBLIC_ORIGIN=https://your-device.your-tailnet.ts.net
```

The value must be the exact public origin used by the browser. Mutation requests with a missing or mismatched `Origin` are rejected.

Tailscale Funnel and other public-tunnel exposure are **not** the recommended deployment model for the current alpha. Do not expose the OpenCode port or Codex app-server directly.

## Credential handling

Do not place OpenCode, Codex, GitHub, provider, or DevMoter credentials in frontend source, browser storage, public Issues, screenshots, or logs.

The generated DevMoter password file and OpenCode password file are host-side secrets. Keep their filesystem permissions restricted and rotate them if they are disclosed.

## MCP configuration privacy

DevMoter's MCP management responses mask all non-empty configured environment values, regardless of variable name. A masked value is a keep-existing marker for that same server and key, not a new credential. Empty values remain empty. This protects configuration responses; it is not encrypted storage, an MCP tool authorization mechanism, or an operating-system sandbox. Treat configured MCP processes as privileged host integrations and grant only the credentials they require.

## Host integration boundary

The Antigravity and Claude Code launchers are treated as privileged host integrations:

- integration endpoints are behind the same DevMoter authentication boundary as the rest of the UI/API;
- mutation routes additionally require exact same-origin browser requests;
- integration action/status routes use authenticated same-origin POST because those routes launch integrations or perform stateful discovery. Installer v2 setup endpoints are a separate localhost-only surface: status is read-only GET, while plan/execute are mutation POSTs covered by the global exact-Origin boundary;
- project working directories are resolved from the existing registered Project ID rather than accepting arbitrary paths from the browser;
- launch commands use fixed executable/argument arrays and do not invoke a shell;
- child processes deny secret-like environment variables by default; only narrowly scoped credentials for the matching provider may be inherited (for example Anthropic credentials for Claude Code, or Gemini/Google API keys for Antigravity);
- common process-injection environment variables such as `NODE_OPTIONS`, `BASH_ENV`, `PYTHONPATH`, and `LD_PRELOAD` are always removed;
- Antigravity Remote URLs are accepted only from the exact `https://antigravity.google.com` origin;
- QR handoff assets are bundled locally; displaying them does not contact a third-party QR service;
- DevMoter does not extract Claude/Antigravity OAuth sessions or turn consumer subscriptions into proxy APIs.

Enabling or hiding an integration in the UI is a presentation preference, **not** an authorization control. Treat anyone with valid DevMoter credentials as able to exercise the host integrations exposed by that installation.

The installed `claude` and `agy` executables remain part of the trusted local-host boundary. DevMoter cannot make a malicious or replaced local executable safe. Keep those tools and the host PATH under the same single-user trust assumptions as the rest of DevMoter.

Antigravity Remote Control is a persistent upstream capability: starting it can outlive the browser tab. Use the explicit Stop action when remote access is no longer needed.

## Browser/device credential caveat

Some optional device-control flows currently persist bearer material in browser `localStorage`. Treat a same-origin script compromise/XSS as capable of acting with the browser's authority. Reducing long-lived script-readable credential material and strengthening CSP/XSS regression coverage are active hardening work.

Do not interpret passkey/device UI as a multi-user authorization boundary.

## Maturity of privileged surfaces

API Chat, reviewed-change/task workflows, automation/control-plane features, and desktop host integrations are **experimental privileged surfaces**. They are implemented, but their end-to-end contract/device coverage is still being expanded. A release should not promote them to fully supported status without the checks in [RELEASE_SMOKE.md](./RELEASE_SMOKE.md).

## Known alpha limitations

- Authentication is single-user and does not provide per-user roles or fine-grained authorization.
- An authenticated user can trigger actions with the effective permissions of the configured coding agents and host integrations.
- Browser-stored device bearer material increases the impact of a same-origin script compromise.
- Security-sensitive behavior can depend on upstream OpenCode, Codex, GitHub CLI, Node.js, reverse-proxy, and operating-system versions.
- Manual and systemd startup paths require real-host parity validation.
- The launcher is intended for a single-user development machine and may manage older matching DevMoter/OpenCode processes during startup.

## Reporting a vulnerability

Please **do not post exploit details, credentials, tokens, private repository contents, or other sensitive material in a public Issue**.

Preferred reporting path:

1. Use GitHub's **Report a vulnerability / private vulnerability reporting** feature for this repository when available.
2. If private vulnerability reporting is unavailable, open a minimal public Issue asking for a private security contact channel. Do not include technical exploit details.

A useful private report includes the affected commit/version, environment, security impact, concise reproduction steps, and suggested mitigation if known. Remove secrets and personal data from logs or screenshots before sharing.

## Dependency and upstream security

Keep Node.js, OpenCode, Codex CLI, GitHub CLI, Tailscale/reverse-proxy components, and the operating system updated according to their respective security guidance. Upstream vulnerabilities should also be reported to the relevant project when appropriate.

## Verification command isolation

Set `DEVMOTER_VERIFICATION_SANDBOX=required` on the host to require Bubblewrap for DevMoter-managed verification commands, including the verification phase of repair. The existing global `DEVMOTER_SANDBOX=required` also requires this isolation and blocks external Codex review/repair execution. Without either required setting, existing verification commands retain host execution for compatibility. A conflicting global `off` setting blocks required verification rather than downgrading.

Required verification uses a dedicated registered project directory, a private temporary home, a fixed minimal environment, read-only system binaries/libraries, and isolated network, PID, IPC and UTS namespaces. It does not mount the host runtime directory or grant extra project access. A failed isolation plan or wrapper execution is not retried on the host. Verification results report the selected execution mode (not an independent attestation of OS isolation).

This is a limited execution profile, not a general external-agent sandbox. Project contents are writable; only register appropriately scoped project directories and keep secrets outside them. Tools installed only in the personal home directory and tests requiring network or host services may not work. CPU/memory quotas, mount provenance, actual namespace availability and ARM64 compatibility require separate host validation.

## Installer v2 foundation (Experimental)

The Setup status endpoint retains DevMoter owner authentication and optional passkey gating, and additionally requires a loopback peer and loopback Host. Tool probes use server-owned executable names and fixed argument arrays, `spawn` with `shell: false`, a filtered environment, bounded output and time, and do not expose executable paths or raw child output to the browser.

`POST /api/setup/plan` is owner-authenticated, exact-Origin checked by the global mutation boundary, passkey-gated when enabled, and loopback-only. Its bounded schema accepts only known tool IDs and fixed desired actions. The planner projects source, privilege, expected changes, notes, and verification from server-owned adapter definitions rather than browser-supplied command data.

`POST /api/setup/execute` is also owner-authenticated, exact-Origin checked, passkey-gated when enabled, and loopback-only. It accepts only a server-issued plan ID plus exact confirmations. Automatic execution is allowlisted to Codex and OpenCode through fixed official npm package identities, a resolved npm executable, fixed argv, `shell: false`, and a writable global prefix whose canonical path is inside the current user's canonical HOME. No browser-supplied package, executable, argv, cwd, environment, or source URL reaches the executor. Claude, Antigravity, GitHub CLI, Tailscale, privilege brokering, provider login, system service mutation, and Tailscale Serve remain manual/out of scope.
