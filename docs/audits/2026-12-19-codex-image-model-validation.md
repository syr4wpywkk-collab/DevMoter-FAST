# Codex 画像対応モデルの事前検証（Issue #984 / I03）

- **日付**: 2026-12-19
- **対象**: `src/codex-reasoning.mjs`, `src/codex-reasoning.d.mts`, `src/codex.ts`, `test/codex-model-catalog.test.mjs`
- **親Issue**: #77

## 変更内容

1. `normalizeCodexModels` でモデル定義の `inputModalities` 配列を正規化（trim + lowercase、空文字除外）して保持するようにした。配列が未提供または配列でない場合はプロパティを付与しない（不明扱い）。
2. `modelSupportsImageInput(model)` を追加し、入力形式サポートを 3 値で分類した。
   - `"supported"`: `inputModalities` に `"image"` を含む → 画像入力を許可。
   - `"unsupported"`: `inputModalities` が配列だが `"image"` を含まない（例: `["text"]`, `[]`）→ `turn/start` 送信前にブロックし、システムメッセージで理由を通知。モデルは自動的に切り替えない。
   - `"unknown"`: `model` が未取得、または `inputModalities` が未提供/非配列 → 互換性のため画像送信を許可（fail-open）。モデルは自動的に切り替えない。
3. `src/codex.ts` の送信処理（`turn/start` および下書き・添付クリアの前）で、画像添付がある場合のみ `modelSupportsImageInput(currentModel)` を検証し、`"unsupported"` の場合は送信を中止するようにした。

## 検証結果

- `node --test test/codex-model-catalog.test.mjs`: pass（新規回帰テストを含む全5件）
- `node --test test/codex-reasoning-contract.test.mjs`: pass

## 残課題・制約

- 対象 Codex CLI 実機のバージョンおよび `model/list` が返す `inputModalities` の上流契約は本環境では未検証。
- `unsupported` 時のメッセージは英語固定のため、必要であれば後続で i18n キー化する。
