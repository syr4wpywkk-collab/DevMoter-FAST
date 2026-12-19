# FX10 Candidate ADR Ledger and Exclusion Gate (#971)

- Parent issue: `#537`
- Related issues: `#99`, `#392`
- Machine-readable source of truth: [fx10-ledger.json](file:///home/hatch/workspace/goals/devmoter-fast-development/hidden_files/agy-fast-issues/wt-971/scripts/fx10-ledger.json)
- Gate script: [fx10-gate.mjs](file:///home/hatch/workspace/goals/devmoter-fast-development/hidden_files/agy-fast-issues/wt-971/scripts/fx10-gate.mjs)
- Status: **All 58 entries are UNAPPROVED (`approved: false`).** This document records adoption/exclusion conditions only and grants no implementation permission.

## Counts

| Status | Count |
| --- | ---: |
| COND | 12 |
| ALT | 37 |
| HOLD | 1 |
| EXCLUDE | 8 |
| **Total** | **58** |

(The remaining 58 P1/P2 candidates and 4 EXIST items belong to FX01–FX09.)

## ADR Required Fields (Per Child Issue)

Before any candidate may be moved to `approved: true`, its child issue ADR must record:

1. 候補ID (`id`)
2. 課題 (`problem`)
3. 既存実装と代替案 (`existingAndAlternatives`)
4. 採用範囲 (`scope`)
5. 固定SHA (`pinnedSha`)
6. 依存とライセンス証跡 (`dependencyAndLicenseEvidence`)
7. 脅威分析 (`threatAnalysis`)
8. 実機性能 (`devicePerformance`)
9. 導入と撤退手順 (`rolloutAndRollback`)
10. 承認者 (`approver`)
11. 保守計画 (`maintenancePlan`)

## 条件付き12件 (COND)

| ID | 候補 | 分類 | 解除条件 | 状態 |
| --- | --- | --- | --- | --- |
| 004 | CopilotKit | ai | OSSパッケージ限定、商用・cloud除外、assistant-ui不足を実証 | 未承認 |
| 007 | MCP TS SDK | ai | 対象版/ファイルごとのMIT/Apache移行状態と通知、既存MCP契約互換 | 未承認 |
| 017 | Dockview | ui | MIT coreの正確なpath/package範囲を固定、enterprise混入0、分割UIとの差分 | 未承認 |
| 022 | CodeMirror 6 | render | 旧archiveを避け、現行上流/npm provenance・全package licenseを照合 | 未承認 |
| 023 | Tree-sitter | render | 文法・query・WASM・native artifact個別ライセンス、ARM64 | 未承認 |
| 026 | Lezer | render | 現行上流と各npm packageの取得物照合、CodeMirror必要時のみ | 未承認 |
| 054 | PGlite | data | PostgreSQL/WASM/拡張の許諾を個別確認、Baseと重複しない限定用途 | 未承認 |
| 059 | sql.js | data | SQLite/public domain・WASM/Emscripten等の別条件をOSポリシーで確認、Base重複禁止 | 未承認 |
| 062 | BullMQ | jobs | Pro/商用除外、Redis互換依存と配布条件、Agent実行基盤を新設しない | 未承認 |
| 083 | Promptfoo | observability | OSS CLIのみ、cloud/enterprise除外、評価データ外部送信既定禁止 | 未承認 |
| 091 | Electron | device | Chromium/Node/同梱物のNOTICE/SBOM、OS既存デスクトップ方針を確認、contextIsolation/sandbox有効、nodeIntegration無効、IPC認可 | 未承認 |
| 115 | OPA | authz | OS共通認可契約との整合、policy管理/署名/失敗時拒否、独立認可サービスを無断増設しない | 未承認 |

## 比較候補37件 (ALT)

| 分類 | 候補ID / 名称 | 比較・採用条件 | 状態 |
| --- | --- | --- | --- |
| AI | 003 AI Elements / 008 A2A / 010 Genkit | assistant-ui/ACP/AI SDKとの必要性比較 | 未承認 |
| UI | 013 Base UI / 018 Floating UI / 019 Vaul | Radix等既存部品で代替不能な場合のみ | 未承認 |
| 描画 | 025 Prism / 041 react-markdown / 047 MathJax | Shiki/Streamdown/KaTeXとの比較、単一経路 | 未承認 |
| 状態 | 033 TanStack Router / 035 Jotai / 037 Immer / 038 RxJS / 040 Valibot | 既存ルーター/状態・Zodとの比較 | 未承認 |
| データ | 053 localForage / 055 Drizzle / 056 Kysely / 058 Automerge | Dexie/Yjs/既存ストアとの比較、Base再実装禁止 | 未承認 |
| ジョブ | 061 Temporal / 063 Graphile Worker / 064 Agenda / 069 Bottleneck | Agent/Connect Workflowに所属する機能は非対象、FAST内部負荷制御が不足時のみ。追加常駐サービスは既定禁止 | 未承認 |
| 可視化 | 072 Recharts / 073 Chart.js / 080 React Grid Layout | ECharts/既存パネルとの比較 | 未承認 |
| 観測 | 082 OpenLLMetry / 085 Winston / 090 Ragas | OTel/Pino/評価基盤との比較、Pythonランタイム追加の根拠 | 未承認 |
| 端末 | 092 Tauri / 093 Capacitor / 094 Framework7 / 095 Ionic / 096 React Native / 097 Expo | 既存iOS/Android/PWA/Electron方針を壊さない。全面移植は別承認 | 未承認 |
| テスト | 102 Vitest / 103 Jest | node:testと比較、並行標準化しない | 未承認 |
| 認可 | 116 Casbin | 共通認可契約に従属、別ポリシー正本を作らない | 未承認 |

## HOLD (1件)

| ID | 候補 | 保留理由 | 状態 |
| --- | --- | --- | --- |
| 087 | prom-client | 現行canonical上流、保守状態、配布物ライセンスを解決するまで保留 | 保留（未承認） |

## EXCLUDE (8件)

| ID | 候補 | 除外理由 | 状態 |
| --- | --- | --- | --- |
| 027 | jsdiff | 今回MIT/Apache限定の直接候補選定から除外（OS既存承認・ポリシー変更なし） | 除外（未承認） |
| 049 | Graphviz | 同上 | 除外（未承認） |
| 050 | Vega-Lite | 同上 | 除外（未承認） |
| 052 | idb | 同上 | 除外（未承認） |
| 066 | node-cron | 同上 | 除外（未承認） |
| 074 | D3 | 同上 | 除外（未承認） |
| 077 | ELK | 同上 | 除外（未承認） |
| 108 | axe-core | 同上 | 除外（未承認） |

## CI Exclusion Gate Usage

```bash
node scripts/fx10-gate.mjs
```

The gate fails if:
1. Ledger counts deviate from `12 COND + 37 ALT + 1 HOLD + 8 EXCLUDE = 58` or contain duplicate IDs.
2. Any commercial/enterprise/cloud package listed in the ledger is present in `package.json`.
3. Any unapproved candidate (`COND`, `ALT`, `HOLD`, `EXCLUDE`) package is present in `package.json` without `approved: true` and a `childIssue` reference.
4. Two or more `ALT` candidates from the same category are introduced simultaneously.
