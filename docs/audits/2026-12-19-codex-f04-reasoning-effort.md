# Audit: Issue #988 [Codex][Medium][F04] Dynamic Reasoning Effort Display

- Date: 2026-12-19
- Issue: #988 (migrated from Devmoter-OS #93, parent #77)
- Status: Resolved (verified against existing implementation + added regression test)

## Summary

The Codex reasoning effort picker already derives its options dynamically from the upstream `model/list` `supportedReasoningEfforts` metadata and excludes/resets unsupported values.

## Verification Points

- `src/codex-reasoning.mjs`:
  - `normalizeCodexModels()` normalizes `defaultReasoningEffort` and `supportedReasoningEfforts` per model.
  - `reasoningChoices(model)` returns only `"auto"` plus the reasoning efforts advertised by the model.
  - `reconcileReasoningMode(savedMode, model)` resets any saved non-`"auto"` mode to `"auto"` when `supportedReasoningEfforts` is non-empty and does not include it.
  - `applyReasoningToTurnStart(params, mode)` passes `effort` when non-`"auto"` and omits it for `"auto"`.
- `src/codex.ts`:
  - `reasoningLabel()` maps `none`, `minimal`, `low`, `medium`, `high`, `xhigh` to i18n labels and falls back to the raw effort string for future upstream values.
  - `syncReasoningLabels()` reconciles and persists `reasoningMode` whenever the selected model does not support the saved value.
  - `showReasoningPicker()` populates the modal strictly from `reasoningChoices(model)`.

## Regression Tests

- `test/codex-reasoning-contract.test.mjs`
  - Added test verifying `xhigh` and custom (`max`) efforts appear and survive reconciliation only when advertised by the model, and reset to `"auto"` when omitted.
  - Command: `node --test test/codex-reasoning-contract.test.mjs` -> 6/6 pass.

## Remaining Limitations

- Live upstream CLI version and app-server wire contract were not executed in this environment; verification is based on unit/contract tests against the normalized `model/list` fixture.
