# Family Migration Inventory (Issue #982)

Phase 0 inventory and removal gate for migrating duplicated Family features out of DevMoter-FAST into their canonical owning products.

Machine-readable source of truth: [`server/family-migration-inventory.mjs`](../server/family-migration-inventory.mjs) (verified by [`test/family-migration-inventory.test.mjs`](../test/family-migration-inventory.test.mjs)).

## Rules

- Do **not** remove a legacy privileged implementation until its owning product passes auth, ownership, API contract, and verification gates.
- Do **not** treat hiding UI as completion.
- If a target Family product is unreachable, **fail closed** — never fall back automatically to a legacy privileged implementation (`allowLegacyFallback: false`).
- Keep **Sentinel** independent.

## Responsibilities & Gate Status

| Priority | ID | FAST Responsibility | Owner Product | App Registry IDs | Gate Status |
|---|---|---|---|---|---|
| 1 | `terminal` | Terminal/PTY/WebSocket/session management | DevMoter-Terminal | `terminal` | `gated` (PR #100 / #101 / #111) |
| 1 | `git` | Git/GitHub repository ops, diff, review | DevMoter-Git | `git`, `review` | `gated` |
| 2 | `knowledge` | Notes and project knowledge | DevMoter-Knowledge | `knowledge` | `gated` |
| 2 | `office-math` | Office editing and math engine | devmoter-office / rust-math-engine | `office` | `gated` |
| 3 | `browser` | Browser and preview automation | DevMoter-Browser | `browser` | `target_unready` |
| 3 | `vault` | Secret store and broker | DevMoter-Vault / Security Agent | — | `target_unready` |
| 3 | `auth-audit` | Shared auth, authorization, audit | HOME / Security Agent | — | `gated` |
| 3 | `base` | Shared data management | DevMoter-Base | — | `gated` |
| 3 | `agent` | Autonomous agents, fleet, orchestration | DevMoter-Agent | `agents` | `gated` |
| 3 | `home` | HOME launcher and global dashboard | Devmoter-HOME | `mission-control` | `gated` |

## Preserved in FAST

- AI chat bridges (OpenCode/Codex/Devin/Antigravity), API Chat, model selection, reasoning effort, history, streaming, send, and image attachments.
- Authenticated Family API client, project selection, file references, approval display, and status indicators needed for chat.
- GitHub OAuth sign-in unrelated to repository operations.
- Shared CLI launch helpers needed by AI chat bridges.

## Related Tracking

- Terminal roadmap: `#101` (`#102`–`#112`), local foundation & ownership fixes: `PR #100` (Draft), cutover gate: `#111`.
- Audit issues to track separately (do not close merely by deleting code): `#32`, `#45`, `#77`.
