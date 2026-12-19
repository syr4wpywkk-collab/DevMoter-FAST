# Codex F02 Audit Note: Hidden Model Handling (#991)

- **Date:** 2026-12-19
- **Issue:** #991 (`[Codex][Low][F02] 非表示モデルの扱いを明確化`, parent #77)
- **Status:** Re-audited statically; target CLI version / live upstream contract remains unverified.

## Upstream Contract (as documented in this repo)

- `src/codex-reasoning.mjs` documents Codex app-server `model/list` (`codex-rs` app-server-protocol v2 `ModelListParams`: `cursor`, `limit`, `includeHidden`).
- `model/list` is cursor-paginated and omits rows flagged `hidden` unless `includeHidden: true` is sent.
- Returned `hidden` rows are already scoped by the upstream app-server to models available to the current account. No access to out-of-contract models is added by DevMoter-FAST.

## Behavior in DevMoter-FAST

- `loadModelCatalog()` fetches all pages via `fetchAllCodexModels(...)` with `includeHidden: true`.
- `normalizeCodexModels()` normalizes `hidden` to a strict boolean (`Boolean(model?.hidden)`).
- In `src/codex.ts`, non-hidden models are rendered first; hidden models are rendered below them under a single `.cx-model-group` header (`codex.models.otherGroup`) and each hidden button is explicitly tagged with `data-model-hidden="true"`.

## Regression Test

- `test/codex-model-catalog.test.mjs` verifies:
  - `normalizeCodexModels()` preserves `hidden: false` (default) and `hidden: true`.
  - `src/codex.ts` renders the `cx-model-group` header using `codex.models.otherGroup` and sets `option.dataset.modelHidden = "true"` only for hidden models.
