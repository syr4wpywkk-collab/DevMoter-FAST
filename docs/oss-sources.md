# OSS Sources Ledger

Candidate / reference-only OSS. Code is not held in this repository;
entries record upstream URL, pinned tree SHA, and license only
(2026-12-18 policy: used OSS = dependency declaration,
candidate OSS = ledger only, modified OSS = submodule/fork).

| Name | Upstream | Pinned tree SHA | License | Notes |
|---|---|---|---|---|
| hermes-agent | https://github.com/NousResearch/hermes-agent | 95ba0f18294ad273efe255ee76fe66461fb0acbe | MIT (Copyright (c) 2025 Nous Research) | Vendored copy removed 2026-12-19 (361MB / 30,374 files). FAST does not depend on it; re-adding the path is blocked by `scripts/oss-supply-chain-gate.mjs`. |
