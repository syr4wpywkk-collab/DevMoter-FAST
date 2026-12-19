# ADR: FX02 実行状態機械・イベント再接続・操作認可 (#980)

- **Status**: Proposed (Minimal zero-dependency slice)
- **Issue**: #980 (migrated from Devmoter-OS #559)
- **Parent / Related**: #537 / #99 #392

## 1. 既存契約の棚卸し

| File | Current Role | Keep / Extend |
| --- | --- | --- |
| `src/execution-state.mjs` | Codex / OpenCode 状態変換 (`running`, `waiting_for_approval`, `waiting_for_input`, `completed`, `failed`, `interrupted`, `idle`) | **Keep & Extend**: 既存 export を維持し、canonical run 状態 (`queued`, `running`, `awaiting_approval`, `cancelling`, `succeeded`, `failed`, `cancelled`, `unknown`) と別軸の接続状態、終端逆戻り禁止遷移を追加。 |
| `src/event-recovery.mjs` | `recoverAfterEventOpen(refresh, report)` | **Keep & Extend**: 既存 export を維持し、event envelope 検証 (size/depth/unknown kind) と cursor ベースの欠落・重複・順序逆転検出トラッカーを追加。 |
| `src/reconnect-policy.mjs` | `reconnectDelay`, `shouldScheduleReconnect`, `shouldOpenEventSource` | **Keep**: 上限付き指数バックオフ (1s..15s) と多重再接続抑止をそのまま利用。 |
| `server/operation-registry.mjs` | `createOperationRegistry`, `normalizeOperationId` | **Keep & Extend**: 既存 `claim(scope, id, now)` を維持し、`owner`/`device`/`project` 束縛 + payload digest 照合の `claimScoped` および承認検証 `verifyApprovalGrant` を追加。 |
| `server/auth-guard.mjs` | Basic 認証総当たり対策 (IP / IP×user ロック・fail closed) | **Keep**: 変更なし。 |
| `server/agent-run-registry.mjs` | サーバー側 run 正本管理 | **Keep**: 既存責務移管を妨げないため未変更。 |

## 2. 未承認依存候補の扱い

以下の候補は **未承認** のため `package.json` には追加しない。

- FAST-031 TanStack Query / 034 Zustand / 036 XState / 039 Zod / 067 p-queue / 068 p-retry / 117 Ajv / 118 jose

本スライスは Node.js 標準 (`node:crypto`) と既存 ESM モジュールのみで実装する。将来承認された場合も、各モジュールの公開関数シグネチャを境界として差し替え可能。

## 3. 境界と安全不変条件

1. **状態軸分離**: 実行状態 (`run`) と接続状態 (`connection`) を別軸とする。サーバーが正本、UI は投影。
2. **終端不可逆・unknown 非自動再送**: `succeeded` / `failed` / `cancelled` からの逆戻りを禁止する。`unknown` はサーバー照会 (`reconcileUnknownRunState`) のみで解決し、自動再送しない。
3. **イベント検証**: `schemaVersion`, `eventId`, `runId`, `sessionId`, `sequence`, `occurredAt`, `kind`, `payload` を検証し、未知 `kind`・サイズ超過・深さ超過を拒否する。
4. **操作冪等性**: 変更要求を `ownerId` / `deviceId` / `projectId` / `scope` / `operationId` に束縛し、同一 ID で異 payload digest の場合は `conflict` として拒否する。
5. **承認検証 (fail closed)**: `ownerId`, `deviceId`, `projectId`, `runId`, `contentDigest`, 期限, 取消状態, 一回性 (`usedGrantIds`) をサーバー側で照合し、不一致・失効・取消・再利用は拒否する。

## 4. ロールバック計画

本変更はすべて additive な export 追加であり、既存呼び出し元は変更していない。問題が発生した場合は `src/execution-state.mjs`, `src/event-recovery.mjs`, `server/operation-registry.mjs`, 本 ADR, および `test/fx02-execution-state-recovery-auth.test.mjs` を revert するだけで完全に復旧する。
