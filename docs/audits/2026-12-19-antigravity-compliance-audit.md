# Antigravity 公式規約・サポート対象インターフェース監査

- **対象Issue**: #1058 (`[AG-01][P0] Antigravity: 公式規約・サポート対象インターフェースの監査`)
- **移行元**: `https://github.com/syr4wpywkk-collab/Devmoter-OS/issues/8`
- **監査日**: 2026-12-19
- **ステータス**: 一部未確認（規約適合確認が完了するまで実運用有効化しない）

> [!NOTE]
> 本ドキュメントはリポジトリ内の既存実装（`server/antigravity-adapter.mjs`, `server/setup/adapters/antigravity.mjs`, `src/antigravity.ts`）と一次資料参照先を棚卸しした監査記録です。外部規約の最終版・施行日および法務判断が未確認の項目は「要確認 / 無効維持」として分類しています。

## 1. 一次資料リンク

| 種別 | URL / 参照先 | 確認状況 |
| --- | --- | --- |
| 公式サイト / インストーラー案内 | https://antigravity.google.com | リポジトリ内で参照済み (`ANTIGRAVITY_INSTALL_URL`) |
| 既存アダプター実装 | [server/antigravity-adapter.mjs](../../server/antigravity-adapter.mjs) | 棚卸し済み |
| セットアップアダプター | [server/setup/adapters/antigravity.mjs](../../server/setup/adapters/antigravity.mjs) | 棚卸し済み |
| フロントエンドUI | [src/antigravity.ts](../../src/antigravity.ts) | 棚卸し済み |
| 関連テスト | [test/antigravity-adapter.test.mjs](../../test/antigravity-adapter.test.mjs) | 棚卸し済み |

## 2. 規約・仕様の確認項目（要確認事項）

| 項目 | 現状の確認状況 | 方針 |
| --- | --- | --- |
| 公式規約の版・施行日 | 未確認（本オフライン環境から最新規約本文を取得できない） | 確認完了まで実運用有効化しない |
| CLI公式仕様 (`agy`) | 既存アダプターは `--input-format text --output-format stream-json --print-timeout 0` 等を使用 | 現行テスト済みサブセットのみ許可。未確認フラグは無効維持 |
| ACP公式仕様 | リポジトリ内の Antigravity 実装には ACP 連携なし | 未確認のため無効維持 |
| 利用資格・プラン条件 | 未確認 | 確認完了まで実運用有効化しない |
| 再配布条件 | 未確認（バイナリの同梱・再配布は行っていない） | 未改変の公式ランタイムをユーザー環境へ都度導入する前提 (`installSourceClass: "C"`, `confirmation-required`) |
| 認証方式 | 公式CLIの認証状態のみをプローブし、トークン抽出や独自保存は行わない | 未確認の認証バイパス・資格情報流用は禁止 |
| 遠隔操作・ヘッドレス利用条件 | 未確認 | 規約適合確認が済むまで遠隔実運用は有効化しない |

## 3. 旧実装の機能別 再利用可否判断表

| 機能 / インターフェース | 実装箇所 | 分類 | 根拠・制約 |
| --- | --- | --- | --- |
| 固定 argv での `spawn(bin, argv, { shell: false })` 実行 | `server/antigravity-adapter.mjs` | **再利用可（条件付き）** | コマンドインジェクション防止済み。ただし規約確認完了まで実運用有効化しない |
| `--input-format text` / `--output-format stream-json` / `--print` | `server/antigravity-adapter.mjs` | **再利用可（条件付き）** | 既存ユニットテストで検証済み。公式仕様変更時は再監査が必要 |
| `--conversation` / `--model` / `--mode` / `--effort` / `--sandbox` / `--add-dir` | `server/antigravity-adapter.mjs` | **再利用可（条件付き）** | 許可値・形式バリデーション済み。公式CLIのサポート範囲と突合が必要 |
| `--dangerously-skip-permissions` | `server/antigravity-adapter.mjs` | **無効 / 禁止** | 明示的に拒否 (`AntigravityError` 403 `permission_bypass_blocked`) |
| 公式インストーラー検出 (`installSourceClass: "C"`) | `server/setup/adapters/antigravity.mjs` | **再利用可** | `installStatus: "confirmation-required"` を維持し、自動実行しない |
| ワークスペース外ディレクトリ実行 | `server/antigravity-adapter.mjs` | **無効 / 禁止** | 登録済みワークスペースルート内のみ許可 |
| 認証失敗・権限拒否の分類とシークレット伏字化 | `server/antigravity-adapter.mjs` | **再利用可** | `redactLogText` / `redactSecretsInText` と保守的なエラー分類を実装済み |
| ACP / 未確認の遠隔操作インターフェース | なし（未実装） | **無効維持** | 一次資料確認後に別タスクで判断 |

## 4. 残課題

- オンライン環境または公式資料から、最新の利用規約（版・施行日）、利用資格、再配布、認証、遠隔操作に関する一次資料URLと条項を追記する。
- 上記の確認が完了するまで、実運用での有効化は行わない。
