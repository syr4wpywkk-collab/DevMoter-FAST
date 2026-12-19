# FAST split audit 2026-12-19 (git / terminal / office)

Bundled independent copies already removed: `base/` + `math-engine/`
(PR #1150), `hermes-agent/` (PR #1151, ledger in `docs/oss-sources.md`).

## Kept: integrated FAST features, not bundled copies

- Office: `server/office/` (4.5MB) is wired into `server.mjs`
  (`/api/office/*` routes, `createOfficeStore`/`createOfficeAi`) and
  `src/office.ts` / `src/office-editor.ts`. `vendor/genoffice`,
  `vendor/calc-wasm`, `vendor/pdfjs` etc. are its pinned dependencies.
  Standalone `devmoter-office` exists, but removing this would delete
  FAST's office feature, not just a duplicate copy.
- Terminal: `server/terminal.mjs`, `terminal-websocket.mjs`,
  `terminal-session-store.mjs` are created in `server.mjs`
  (`createTerminalManager`) with tests under `test/terminal-*.test.mjs`.
  Standalone `DevMoter-Terminal` exists; same reasoning as Office.
- Git: `server/git-workspace.mjs` and `server/github.mjs` are imported
  by `server.mjs` for workspace diff/status and GitHub repo picking.
  Standalone `DevMoter-Git` exists; same reasoning as Office.

Removing any of these is a feature-removal decision, not a split.

## Kept pending standalone entity

- `devin-harness/` (276KB): README states it is an independent
  subproject; no standalone repository found, so kept to avoid loss.
- `deepseek-harness-mobile/` (108KB): CI runs its tests
  (`.github/workflows/ci.yml`); parity with the private
  `deepseek-hernes-mobile` repo is unverified, so kept.

## Removed in this change

- `product-lab/` — stale 2026-09-29 issue-triage note, no references.
