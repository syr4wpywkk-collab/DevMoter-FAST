# License CI & Ruleset Audit Status (Issue #983)

Migrated from `syr4wpywkk-collab/Devmoter-OS#392`.

This slice does **not** prove full legal compliance. Unresolved items are kept explicitly open.

## Checklist Status

| Item | Status | Notes |
| --- | --- | --- |
| SPDX parser, `OR` selection, `WITH` exception, policy evaluation | Partial (implemented slice) | Added `scripts/spdx-license.mjs` and `test/spdx-license.test.mjs`. File-scope and asset-level license evidence still pending. |
| Initial Actions run & scanner verification (`conditional`/`onnxruntime`) | Open | Requires GitHub Actions run logs and PR #391 artifacts. |
| Transitive dependency resolution (ORT) & `SOURCES.tsv`/SBOM reconciliation | Open | No `SOURCES.tsv` or ORT integration present in this worktree yet. |
| Upstream artifact/LICENSE/NOTICE hash pinning & obligations ledger | Open | Pending hash manifest and exception ledger. |
| Audit toolchain pinning, OSV, `cargo-deny`, `actionlint`, `zizmor`, Gitleaks, ARM64 | Open | Pending CI workflow additions and external tool pinning. |
| Complete NOTICE, source-offer obligations, release SBOM/signing | Open | Existing `THIRD_PARTY_NOTICES.md` covers current bundled assets only. |
| GitHub Ruleset / branch protection (`devmoter-compliance-required`) | Open (not applied) | Requires repository admin permissions and GitHub plan support. |
| Cross-repo pinned reusable workflow rollout | Open | Pending initial workflow verification on this repo first. |
