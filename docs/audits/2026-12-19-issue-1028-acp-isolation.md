# Issue #1028: ACP系統の分離（照合候補）— 調査・再照合記録

- **Issue**: `#1028` (`[Security][Devin][Medium-01][暫定] ACP系統の分離（照合候補）`)
- **移行元**: `syr4wpywkk-collab/Devmoter-OS#40`（親Issue: `#32`）
- **対象コミット**: `9eca5a03d`（`agy/issue-1028`）
- **ステータス**: 暫定・要元監査照合（本調査時点では現行コード上の既知のACP分離境界は確認済み。元監査レポート本文は本ワークツリー外のため指摘ID・重大度は未確定）

## 1. 現行コードのACP関連箇所と分離状態

| 領域 | パス | 状態 |
| --- | --- | --- |
| ACP互換アダプター | [server/acp-adapter.mjs](../../server/acp-adapter.mjs) | 実装済み（既定無効）。`ACP_ALLOWED_ENV_KEYS` / `ACP_ALLOWED_LC_KEY` による環境変数許可リストと `PROCESS_INJECTION_ENV_KEYS` 除外を `assertCliReady` および `spawn` の双方に適用。`initialize` で `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }` を明示し、暗黙のFS/Terminal権限を付与しない。1 MiB 受信上限、`protocolVersion === 1` 検証、`session/new` の絶対パス `cwd` 検証あり。 |
| 開発ワークフロー統合 | [server/dev-workflows.mjs](../../server/dev-workflows.mjs) | `adapters.acp.enabled` は既定 `false`。`normalizeAcpEnvPassthrough` を利用。 |
| Devinハーネス ACPアダプター | [devin-harness/src/adapters/acp-runner.ts](../../devin-harness/src/adapters/acp-runner.ts) | v1 スタブのみ（`run()` は未実装エラーを送出）。既定は print ランナー。 |
| 回帰テスト | [test/acp-adapter.test.mjs](../../test/acp-adapter.test.mjs) | 8件すべて成功。v1初期化、相対 `cwd` 拒否、アダプター優先順、`acpChildEnv` 許可リスト、明示オーバーライド、spawn済みCLIの環境変数分離、`cliDefinition` 準備チェック時の環境変数フィルタをカバー。 |

## 2. テスト実行結果

```text
node --test test/acp-adapter.test.mjs
# tests 8, pass 8, fail 0 (duration ~1.06s)
```

## 3. 未確定事項と残作業

- 2026-12-03 の元監査レポート（High 7件・Medium 5件）および `Devmoter-OS#40` の個別指摘ID・対象コミットは本リポジトリ内に存在しないため、照合は未完了。
- 現行コード（`9eca5a03d`）に対して追加のコード修正は行っていない（既存の分離テストがすべて通過しているため）。
- 次のステップ:
  1. 元監査の指摘ID・対象コミット・再現手順を照合し、既知対策で解消済みか、未対応の境界（例: `clientRequestHandler` 呼び出し元や `envPassthrough` 設定経路）があるかを確定する。
  2. 未対応の境界が確認された場合は、最小修正と回帰テストを追加する。
  3. 親Issue `#32` の追跡状態を更新する。
