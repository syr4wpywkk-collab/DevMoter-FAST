# SSE Session Owner Authorization Reconciliation (#1032)

- **Issue**: `#1032` (`[Security][Devin][High-04][暫定] SSEのセッション所有者認可（照合候補）`)
- **Source**: Migrated from `syr4wpywkk-collab/Devmoter-OS#36` (parent `#32`)
- **Inspected commit**: `9eca5a03d`
- **Date**: 2026-12-19
- **Status**: **暫定 / 未確定 (Provisional — pending original 2026-12-03 audit report ID matching)**

## Summary

This note records a targeted inspection of SSE (`text/event-stream`) endpoints in DevMoter-FAST for session/owner authorization behavior. Because the original 2026-12-03 Devin audit report IDs and exact findings were not attached to `#1032`, this record does **not** confirm or dismiss the vulnerability on its own.

## Inspected Endpoints

| Endpoint | Location | Owner / Session Authz Behavior |
| --- | --- | --- |
| `GET /api/agent-runs/events` | `server/agent-run-api.mjs` (lines 63–100) | Calls `authenticateDevice(req)` before opening the stream and re-verifies `currentDevice.id === device.id` in `verifyDeviceStillActive()` before writing each `state` event, closing the stream on mismatch or failure. |
| `GET /api/codex/events` | `server.mjs` (`codexEvents`, lines 3326–3360; routed at line 5153) | Relies on the outer HTTP handler for access control; broadcasts `codex` events (`notification`, `server-request`, `offline`, `online`, `sleeping`) without per-event owner filtering or device re-verification. |
| `GET /api/devin/events` | `server.mjs` (`devinEvents`, lines 3478–3520; routed at line 5182) | Relies on the outer HTTP handler for access control; broadcasts all `devin` events and replays `devin.pendingPermissionRequests()` on connect without per-event session/owner filtering or device re-verification. |
| OpenCode SSE sleeping stream | `server.mjs` (lines 5255–5289) | Emits `sleeping` and heartbeat SSE frames without per-session payload. |

## Verification Run

- Ran `node --test test/agent-run-api.test.mjs` to confirm the existing `/api/agent-runs/events` authorization coverage.

## Open Items (for Parent `#32`)

- Match this candidate against the original 2026-12-03 audit finding ID, target commit, severity, and exact code location (deduplicate if overlapping with other Devin/SSE findings).
- If multi-session or multi-owner isolation is required on `/api/devin/events` or `/api/codex/events`, add per-event owner filtering and active-device re-verification matching `server/agent-run-api.mjs`, along with regression tests.
- Record re-audit outcome or false-positive rationale and update parent issue `#32`.
