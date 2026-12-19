# Antigravity ARM64 real-device verification & release gate (AG-24 / #1037)

> **Status: BLOCKED / NOT RELEASED.**
> This document defines the **required** release gate and real-device verification
> checklist for AG-24. It records required testing, **not** completed testing.
> Do **not** enable Antigravity in production until AG-01 is complete, and do
> **not** release until every gate below is satisfied.

Migrated from `https://github.com/syr4wpywkk-collab/Devmoter-OS/issues/31`.

## Dependencies

- AG-01 through AG-23 (all P0 items must be completed and merged before release).
- Legacy implementation remains in `products/DevMoter`; do not perform a full revert.

## Common constraints

- Use only the **unmodified official runtime** and **officially documented interfaces**.
- Do **not** bundle or redistribute official Antigravity binaries in this repository.
- Do **not** enable Antigravity for production operation until AG-01 is completed.
- Never paste credentials, OAuth tokens, session cookies, or private URLs into issues or PRs.

## Release gates

All items must be checked before tagging or deploying a release:

- [ ] **All P0 complete**: AG-01 through AG-23 P0 items are closed and verified.
- [ ] **Policy & ToS compliance**: Unmodified official runtime, no unauthorized bundling, official interfaces only.
- [ ] **CI green**: `npm run typecheck`, `npm run lint`, `npm run build`, `npm test`, `npm run security:audit`, and `npm audit --audit-level=high` pass (see [release-smoke.md](release-smoke.md)).
- [ ] **Real-device verification complete**: ARM64 Chromebook + iPhone matrix below passed on designated hardware.
- [ ] **Rollback procedure verified**: Rollback steps below have been reviewed and can be executed cleanly.
- [ ] **PR documentation**: Changed files and test results are recorded in the release PR.

## Real-device verification matrix (Debian ARM64 Chromebook & iPhone)

Only run when the official distribution supports the target architecture/platform.
Record `PASS` / `FAIL` / `BLOCKED (unsupported)`, device model, date, and a redacted note.

| ID | Device | Check | Expected result | Result |
| --- | --- | --- | --- | --- |
| AG24-01 | Debian ARM64 Chromebook | Official runtime availability & version check (no bundled binary) | Missing runtime reports `503` / explicit guidance; official runtime passes health check when installed | Pending |
| AG24-02 | Debian ARM64 Chromebook | Server health & adapter startup (`curl -fsS http://127.0.0.1:8787/api/health`) | `devmoter-fast.service` is `active (running)` with no restart loop and no credential leakage in logs | Pending |
| AG24-03 | iPhone (Safari / PWA) | Open Antigravity surface via existing authenticated private route | Status (online / offline / not installed) renders clearly using FAST design language | Pending |
| AG24-04 | iPhone (Safari / PWA) | Execute one harmless prompt in a disposable test project | Response streams/completes through the official interface; errors are readable | Pending |
| AG24-05 | iPhone (Safari / PWA) | Background tab / toggle airplane mode, then return | Connection recovers cleanly without duplicate mutation or crashed session | Pending |
| AG24-06 | Chromebook + iPhone | Return to existing Codex / OpenCode / Local Projects | Existing workflows, login flows, and sessions are unaffected | Pending |

## Rollback procedure

If any release gate or post-deploy check fails:

1. Disable Antigravity in the host configuration (do **not** revert unrelated `products/DevMoter` history).
2. Check out the previous known-good release tag/commit on the target host.
3. Restart the service and verify health:
   ```bash
   systemctl --user restart devmoter-fast.service
   systemctl --user status devmoter-fast.service --no-pager -l
   curl -fsS http://127.0.0.1:8787/api/health
   ```
4. Confirm existing Codex, OpenCode, and login flows respond normally.
5. Record the failure symptom, redacted logs, and rollback commit in the release PR/issue; leave #1037 open.

## Closure rule

Close #1037 only when all release gates pass, AG24-01 through AG24-06 have
recorded real-device results (or official-distribution non-support is explicitly
documented and accepted by the owner), and no high-severity regression remains.
CI passing alone is not completion.
