# OpenCode Audit 31項目 修正追跡・統合ゲート (#1023)

Migrated from `Devmoter-OS#45`.

- 対象: 統合版 `products/DevMoter` OpenCode 連携
- 追跡項目数: 31 (暫定: High 14 / Medium 17)
- 方針:
  - 認証・認可、無課金保証、送信の信頼性、画像のバイナリ転送、SSE/履歴の容量制限を統合ゲートとする。
  - 画像データはブラウザの JSON・通常プロンプト・ログ・SSE・履歴に Base64 を持ち込まない。
  - 必要なプロトコル変換はサーバー側で限定的に実施する。
- 関連ゲート実装: `server/opencode-audit-gate.mjs`

## 完了条件
すべての追跡項目の対応・回帰試験・実機試験（iPhone Safari / Chromebook）・再監査が完了し、無課金モードの課金拒否とメモリ負荷の上限が確認されること。

## 追跡項目一覧

### セキュリティ (10件)
- [ ] #46 [High] 認証必須化
- [ ] #47 [High] API許可リスト
- [ ] #48 [High] 所有者認可
- [ ] #49 [High] SSE認可
- [ ] #50 [High] HTML安全化
- [ ] #51 [High] 容量制限
- [ ] #52 [Medium] 添付割当とTTL
- [ ] #53 [Medium] 実形式検証
- [ ] #54 [Medium] SSE切断解放
- [ ] #55 [Medium] 重複防止 — 既存モジュール: `server/opencode-idempotency.mjs`, `test/opencode-idempotency-55.test.mjs`（統合・実機確認待ち）

### モデル選択・無課金 (5件)
- [ ] #56 [High] 無課金保証 — 既存モジュール: `server/opencode-free-only.mjs`, `test/opencode-free-only-56.test.mjs`（統合・実機確認待ち）
- [ ] #57 [High] 料金情報保持
- [ ] #58 [Medium] 無料優先
- [ ] #59 [Medium] 設定復元
- [ ] #60 [Medium] モデル再検証

### 画像送信 (3件)
- [ ] #61 [High] ネイティブ画像入力
- [ ] #62 [Medium] 画像能力確認
- [ ] #63 [Medium] 部分失敗管理

### メッセージ送信 (8件)
- [ ] #64 [High] 文章保全
- [ ] #65 [High] 添付保全
- [ ] #66 [Medium] 二重送信防止
- [ ] #67 [Medium] 状態分離
- [ ] #68 [Medium] 再送ID
- [ ] #69 [Medium] Enter中断防止
- [ ] #70 [Medium] 非同期競合防止
- [ ] #71 [Medium] 送信時モデル検証

### Base64・バイナリ転送 (5件)
- [ ] #72 [High] ブラウザBase64廃止 — 検出ヘルパー: `assertNoBrowserBase64` in `server/opencode-audit-gate.mjs`
- [ ] #73 [High] SSE・履歴フィルター — 検出ヘルパー: `containsBase64ImageData` in `server/opencode-audit-gate.mjs`
- [ ] #74 [High] バックプレッシャー
- [ ] #75 [Medium] 一括メモリ処理削減
- [ ] #76 [Medium] 画像デコード制限

## 連携・重複管理
- #51 / #75: 容量制限とストリーム保存
- #52 / #63 / #65 / #72: 添付ライフサイクル
- #53 / #76: 画像形式・デコード制限
- #54 / #74: SSEの資源管理
- #55 / #66 / #68: 冪等性
- #56 / #57 / #60 / #71: 無課金・モデル実行制約
- #61 / #62 / #72 / #73: 画像送受信契約
