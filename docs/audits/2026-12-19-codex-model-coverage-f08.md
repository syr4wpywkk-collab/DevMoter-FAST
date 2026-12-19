# Codex Model Coverage Audit (Issue #987 / F08)

- Date: 2026-12-19
- Issue: `#987` (migrated from Devmoter-OS `#97`, parent `#77`)
- Severity: Medium (provisional static audit finding)
- Scope: [src/codex.ts](../../src/codex.ts), [src/codex-reasoning.mjs](../../src/codex-reasoning.mjs), [test/codex-model-catalog.test.mjs](../../test/codex-model-catalog.test.mjs)
- Target CLI in environment: `codex-cli 0.164.0-alpha.9` (`/opt/hatch-image/bin/codex`)

## Finding Summary

F08 requested verification of per-provider model coverage for Codex, noting that the target CLI version and live upstream contract were unverified.

## Current Implementation Verification

1. **Full pagination & hidden models (`fetchAllCodexModels`)**:
   - [src/codex-reasoning.mjs](../../src/codex-reasoning.mjs) sends `model/list` with `{ limit: pageSize, includeHidden: true }` (default `pageSize = 100`).
   - Follows `nextCursor` up to `MAX_MODEL_PAGES = 20`, stopping on null or repeated cursors.
   - Deduplicates models by `model.model` while preserving order.
   - Rejects malformed payloads (`data`/`models` not an array, or non-empty raw list with zero valid entries) by throwing `"Codex returned an invalid model catalog"` before `modelCatalog` is updated in [src/codex.ts](../../src/codex.ts).
2. **Picker rendering ([src/codex.ts](../../src/codex.ts))**:
   - `loadModelCatalog()` calls `fetchAllCodexModels(params => rpc<Json>("model/list", params))`.
   - Guards against stale out-of-order responses with `modelCatalogRequests`.
   - Renders non-hidden models first and hidden models below them under `codex.models.otherGroup`.
3. **Upstream contract boundary**:
   - Codex app-server is the authoritative source of models available under the user's current authentication and configuration via `model/list`.
   - Models not exposed by upstream `model/list` are intentionally out of scope; DevMoter does not hardcode or synthesize per-provider model lists for Codex.

## Regression Test Results

Ran:

```bash
node --test test/codex-model-catalog.test.mjs
```

Result: **3 passed, 0 failed** (389.09 ms):

- `Codex malformed model catalogs fail before assignment and retain the prior list`
- `Codex model picker loads every model/list page, including hidden models (missing-model regression)`
- `model/list pagination stops on a repeated cursor and still rejects corrupt pages`

## Remaining Limitations

- Live authenticated `codex app-server` `model/list` responses were not queried in this runner environment (no live account credentials configured). Re-verification against a live authenticated Codex CLI session should confirm whether any provider-specific models are omitted upstream.
