# FX09 品質保証・実機・性能リリースゲート (#974)

ステータス: **リリース保留（実機検証・負荷計測未実施）**

## 現行 npm scripts（維持）

- `npm run typecheck`
- `npm run lint`
- `npm test`
- `npm run build`
- `npm run security:audit`
- `npm run test:workspace-browser`

## 候補ライブラリ状態（未承認依存は追加しない）

| ID | 候補 | 状態 |
| --- | --- | --- |
| FAST-101 | Playwright | 既存（devDependencies）。実機代用としては扱わない |
| FAST-104 | Testing Library | 未承認・未導入 |
| FAST-105 | fast-check | 未承認・未導入 |
| FAST-106 | MSW | 未承認・未導入（導入時も本番bundle混入禁止） |
| FAST-107 | Storybook | 未承認・未導入（導入時はdev-only） |
| FAST-109 | StrykerJS | 未承認・未導入（対象は重要な認可/状態コードに限定） |
| FAST-110 | Lighthouse | 未承認・未導入 |

## 暫定性能目標（`scripts/release-gate.mjs` で評価）

- 初期 gzip JS 増分: **100 KiB (`102,400 B`) 以内**
- 初期表示 / 操作応答 p95 悪化: **10% 以内**
- アイドル RSS 悪化: **15% 以内**
- 未達の場合は測定値・理由・代替案・承認を記録する。**セキュリティ要件は性能理由で免除しない。**

## 実機検証マトリクス

Playwright WebKit は実機の代用として扱わない（`evaluateDeviceGate` で拒否）。

| 端末/環境 | 状態 | 備考 |
| --- | --- | --- |
| iOS Safari | 未実施 (pending) | リリース保留 |
| iOS WKWebView | 未実施 (pending) | リリース保留 |
| Android | 未実施 (pending) | リリース保留 |
| Chromebook ARM64 | 未実施 (pending) | リリース保留 |
| PWA | 未実施 (pending) | リリース保留 |

## Negative Matrix 対象カテゴリ

- `auth`
- `authz`
- `same-origin`
- `ws-ownership`
- `attachments`
- `events`
- `stop`
- `reconnect`

## ロールバック / 互換性確認

- [ ] 負荷 fixture・失敗再現手順を PR に添付
- [ ] feature flag rollback 手順を確認
- [ ] 旧データ互換テストを確認
- [ ] 親 Issue の G1–G6 ゲート合格を確認
