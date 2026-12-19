# Issue #1031 Audit Status: Devin RPC Session Authorization (Provisional High-05)

- **Issue**: #1031 `[Security][Devin][High-05][暫定] RPCのセッション認可（照合候補）`
- **Migrated from**: `Devmoter-OS#37` (parent `#32`)
- **Date**: 2026-12-19
- **Status**: Partially mitigated / provisional audit recorded

## Scope Inspected

- `server.mjs` — `/api/devin/rpc` (`devinRpc`), `/api/devin/notify` (`devinNotify`), `/api/devin/permission` (`devinPermissionDecision`), and `claimOperation` route guards.
- `server/devin-bridge.mjs` — `DevinBridge` ACP wrapper and permission matching.
- `server/security-helpers.mjs` — RPC allowlist and parameter validation helpers.

## Findings

1. **HTTP-level authorization is present**: `/api/devin/rpc`, `/api/devin/notify`, and `/api/devin/permission` are gated by `claimOperation(req, res, ...)` before dispatching to the bridge.
2. **Missing `sessionId` validation on session-scoped Devin RPCs (fixed)**: Unlike `devinNotify` (`session/cancel`), `devinRpc` checked only the method allowlist and object shape of `params`, without requiring a valid `sessionId` for `session/prompt`, `session/load`, and `session/set_config_option`.
3. **Single-owner model**: `DevinBridge` does not maintain per-user session ownership ACLs. If multi-tenant access is introduced later, explicit session-to-principal binding must be added before exposing `/api/devin/rpc` across users.

## Changes Made

- Added `DEVIN_RPC_ALLOWLIST`, `DEVIN_SESSION_SCOPED_RPC`, and `validateDevinRpcRequest(method, params)` to `server/security-helpers.mjs`.
- Updated `devinRpc` in `server.mjs` to enforce `validateDevinRpcRequest(method, params)` before forwarding to `devin.request`.
- Added regression tests in `test/security/devin-rpc-session-auth.test.mjs`.

## Verification

- `node --test test/security/devin-rpc-session-auth.test.mjs` — 4/4 passed.

## Remaining Items

- Reconcile with the original 2026-12-03 audit report ID/severity once available.
- Update parent issue `#32` tracking status (external to this git worktree).
