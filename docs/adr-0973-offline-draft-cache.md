# ADR-0973: PWA, Offline Draft Store & Session Cache Contract (FX06)

- **Issue**: #973 (migrated from Devmoter-OS#569)
- **Status**: Proposed / Minimal Slice Implemented

## Decision

1. **No unapproved dependencies**: Do not add Dexie (`FAST-051`), Yjs (`FAST-057`), or Workbox (`FAST-060`).
   - Service Worker continues to use the existing zero-dependency `public/sw.js`.
   - Offline draft persistence rules are implemented in `src/offline-draft-store.mjs`.
2. **Yjs Policy**: Not adopted. If a future ADR approves Yjs, it must be restricted to single-owner, same-session draft editing only; permissions, approvals, and execution state must never be synced via CRDT.
3. **Draft Isolation & Lifecycle (`src/offline-draft-store.mjs`)**:
   - Keys are isolated by `ownerId / deviceId / projectId` (and optional `sessionId`).
   - Records carry `schemaVersion` (`1`), with migration from `v0` and safe deletion of corrupted/unknown records.
   - Enforces TTL (`DEFAULT_DRAFT_TTL_MS`), byte/entry limits (`DEFAULT_MAX_BYTES`, `DEFAULT_MAX_ENTRIES`), and LRU eviction.
   - Blocks persistence of sensitive content (private keys, bearer tokens, API keys, password assignments) via `containsSensitiveDraftContent()`.
   - Persistence is opt-in via `persistenceEnabled` and documented by `getStorageScopeDescription()`.
   - Multi-tab conflicts are detected via `expectedRevision` (`DRAFT_CONFLICT`).
   - Logout, unpair, or owner change calls `clearOwner()` / `clearAll()`. Revoked/expired sessions are rejected by `assertSessionActive()`.
4. **No Auto-Mutation on Reconnect**:
   - Drafts are passive (`kind: "draft"`) and separated from any send/mutation queue.
   - `restoreDraft()` requires `{ explicit: true }`. Offline edits, approvals, or executions are never auto-replayed.
5. **Service Worker Contract (`public/sw.js`)**:
   - Only explicitly public PWA metadata assets may be cached.
   - `/api/`, login, pairing, WS, provider, and attachment requests are never cached (network-only).
   - Offline failures return an explicit `503 Service Unavailable` response.
   - Old `devmoter-fast-v*` caches are deleted on worker `activate`.

## Rollback

- Disable draft persistence (`persistenceEnabled: false`) and call `clearAll()` on affected clients.
- Bump the `CACHE` version in `public/sw.js` or unregister the service worker to clear static metadata caches.
