# FX07 Mission Control: Task Visualization & Load Control Contract

Issue: #976 (migrated from Devmoter-OS #572)  
Parent: #537 | Related: #99, #392

## Status & Dependency Decision

All candidate libraries remain **unapproved** and are **not** installed in `package.json`:

| ID | Candidate | Intended Role (if approved later) | Current Decision |
|---|---|---|---|
| FAST-065 | Bree | Internal FAST maintenance (e.g. cache cleanup) only; never schedule CLI runs | Not approved / not installed |
| FAST-070 | Piscina | Bounded CPU-only display prep with worker/queue/time/memory limits | Not approved / not installed; contract implemented in pure ESM |
| FAST-071 | ECharts | Lazy-loaded charts | Not approved / not installed |
| FAST-075 | React Flow | Read-only execution graph view | Not approved / not installed |
| FAST-076 | Cytoscape | Only if large-graph need is confirmed | Not approved / not installed |
| FAST-078 | Dagre | Layout calculation only | Not approved / not installed |

Zero Pro assets or external services are required.

## Non-Goals (Hard Boundaries)

- No autonomous agent orchestration.
- No OS-wide monitoring or external job scheduling.
- No CLI execution scheduling via Bree.
- No permission or mutation actions triggered directly from the graph view.
- Existing `src/mission-control.ts` remains read-only (`GET` only).

## Module Contract (`src/mission-control-fx07.mjs`)

1. **Telemetry Normalization (`normalizeSessionTelemetry`)**
   - Preserves `status`, `progress`, `waitingForApproval`, and `failureReason`.
   - Optional metrics (`tokens`, `durationMs`, `costUsd`) are **never** coerced to `0` when missing or non-finite; they remain `null`.
2. **Owner Isolation & Bounded Graph (`buildBoundedGraphPage`)**
   - Filters sessions, nodes, and edges strictly to the requested `ownerId`; other owners' data is never returned.
   - Enforces explicit limits (`maxNodes`, `maxEdges`, `pageSize`) so a 1000-node / 5000-edge fixture is deterministically paginated and capped with `truncated` / `collapsedCount` metadata.
   - Strips/omits any permission/mutation fields; output is read-only.
3. **Bounded Load-Control Queue (`createBoundedTaskQueue`)**
   - Enforces `maxConcurrency`, `maxQueueSize`, and `timeoutMs`.
   - Saturation returns `{ ok: false, code: "queue_full", reason, retryable: true }`.
   - Cancellation (`cancel(id)` or `AbortSignal`) and timeout abort the task and release the worker slot.
   - Worker errors reject the task and release the worker slot so subsequent tasks continue.
   - `reset()` cancels pending work and restores the queue to a clean idle state.

## Rollback

Remove `src/mission-control-fx07.mjs`, `src/mission-control-fx07.d.mts`, `test/mission-control-fx07.test.mjs`, and this document. No existing routes, UI bundles, or dependencies are modified.
