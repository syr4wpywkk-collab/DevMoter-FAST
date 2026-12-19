# Codex app-server Audit & P0 Release Gate (#1000)

- **Tracking Issue**: DevMoter-FAST #1000 (migrated from Devmoter-OS #77)
- **Audit Date**: 2026-12-03
- **Scope**: Codex app-server static audit — 32 items (High 10 / Medium 20 / Low 2, provisional) across 31 linked issues (#46–#98; `#52` covers both `I04` and `I07`).
- **Release Gate Status**: **HOLD** — external release blocked until P0 permission boundary, model coverage, image transfer, and real-device verification are complete.

## P0 Release Gate

The following 7 High-severity permission boundary items are evaluated together as a single P0 release gate (Critical candidate if combined; unverified against outer auth and device sandbox):

- `C01` (#46) 共通認証（共通）
- `C02` (#48) スレッド所有者認可（共通）
- `C03` (#78) RPC引数検証
- `C04` (#79) 承認者の紐付け
- `C05` (#49) SSE認可（共通）
- `C06` (#80) localImage所有権
- `C07` (#81) 権限ポリシー強制

Additional release gate exit criteria:
- Authentication, authorization, and approval are enforced prior to execution, including independent Sentinel monitoring and stop integration.
- All contractually available models and supported reasoning efforts returned by the CLI are displayed and validated.
- Images are passed as formal `localImage` inputs without streaming large Base64 payloads through browser JSON, SSE, or history.
- Regression tests pass for all 32 items, plus iPhone Safari / Chromebook real-device verification, target CLI version check, and re-audit.

## Tracking Matrix (32 Items / 31 Issues)

### Security (15 items)

| ID | Issue | Severity | Summary | Related Existing Tests | Status |
|---|---|---|---|---|---|
| C01 | #46 | High | 共通認証（共通） | — | open |
| C02 | #48 | High | スレッド所有者認可（共通） | — | open |
| C03 | #78 | High | RPC引数検証 | `test/codex-bridge.test.mjs` | open |
| C04 | #79 | High | 承認者の紐付け | `test/codex-approval-queue.test.mjs` | open |
| C05 | #49 | High | SSE認可（共通） | `test/codex-session-switch-stream.test.mjs` | open |
| C06 | #80 | High | localImage所有権 | — | open |
| C07 | #81 | High | 権限ポリシー強制 | — | open |
| C08 | #82 | Medium | 環境変数最小化 | — | open |
| C09 | #83 | Medium | stdout容量制限 | — | open |
| C10 | #84 | Medium | stdinバックプレッシャー | — | open |
| C11 | #85 | Medium | プロセス回収 | `test/codex-init-cleanup.test.mjs` | open |
| C12 | #86 | Medium | 未対応要求処理 | `test/codex-approval-unsupported.test.mjs` | open |
| C13 | #87 | Medium | 承認キュー | `test/codex-approval-queue.test.mjs` | open |
| C14 | #88 | Medium | エラー情報制限 | `test/codex-send-error.test.mjs` | open |
| C15 | #89 | Medium | イベント整合性 | `test/codex-thread-history.test.mjs` | open |

### Model Selection (8 items)

| ID | Issue | Severity | Summary | Related Existing Tests | Status |
|---|---|---|---|---|---|
| F01 | #90 | Medium | 全ページ取得 | `test/codex-model-catalog.test.mjs` | open |
| F02 | #91 | Low | 非表示モデルの扱い | `test/codex-model-catalog.test.mjs` | open |
| F03 | #92 | Medium | 対応推論強度保持 | `test/codex-reasoning-contract.test.mjs` | open |
| F04 | #93 | Medium | 動的推論強度表示 | `test/codex-reasoning-contract.test.mjs` | open |
| F05 | #94 | Medium | 送信設定との一致 | `test/codex-reasoning-contract.test.mjs` | open |
| F06 | #95 | Low | Defaultの扱い | `test/codex-model-catalog.test.mjs` | open |
| F07 | #96 | Medium | 保存モデル再検証 | `test/codex-model-catalog.test.mjs` | open |
| F08 | #97 | Medium | モデル網羅性検証 | `test/codex-model-catalog.test.mjs` | open |

### Image Transfer (9 items)

| ID | Issue | Severity | Summary | Related Existing Tests | Status |
|---|---|---|---|---|---|
| I01 | #72 | High | ブラウザBase64廃止（共通） | — | open |
| I02 | #73 | High | SSE・履歴画像対策（共通） | — | open |
| I03 | #98 | Medium | 画像対応モデル検証 | `test/codex-model-catalog.test.mjs` | open |
| I04 | #52 | Medium | 添付数・合計容量制限（共通） | — | open |
| I05 | #75 | Medium | 一括メモリ処理削減（共通） | — | open |
| I06 | #76 | Medium | 画像デコード制限（共通） | — | open |
| I07 | #52 | Medium | 保持期限・削除管理（共通） | — | open |
| I08 | #65 | High | 送信失敗時の添付保全（共通） | `test/codex-send-failure-ui.test.mjs` | open |
| I09 | #63 | Medium | 部分失敗管理（共通） | `test/codex-send-failure-ui.test.mjs` | open |
