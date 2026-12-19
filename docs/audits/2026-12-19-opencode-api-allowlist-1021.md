# Re-audit: OpenCode API Allowlist (#1021 / S02)

Date: 2026-12-19
Issue: #1021 (`[OpenCode][High][S02] OpenCode APIの許可リスト`)
Migrated from: `syr4wpywkk-collab/Devmoter-OS#47`

## Findings

The current `DevMoter-FAST` codebase already enforces a deny-by-default allowlist for the `/api/opencode/*` proxy:

1. **Explicit route and HTTP method allowlist**: [server/proxy-route-policy.mjs](../../server/proxy-route-policy.mjs) defines `PROXY_ROUTE_TABLE` (8 `GET` read routes and 5 `POST` write routes) and `classifyProxyRoute(method, policyPath)`. In [server.mjs](../../server.mjs), `proxy()` rejects any route where `classifyProxyRoute` returns `null` with `404` without contacting upstream.
2. **Path normalization and query parameter validation**: In [server.mjs](../../server.mjs), `buildOpenCodeUpstreamTarget()` normalizes the path and rejects traversal (`..`), scheme segments, control characters, and disallowed characters. `buildOpenCodeUpstreamQuery()` enforces per-route query parameter allowlists (`limit`, `order`, `refresh`), forbids directory/project override parameters (`directory`, `dir`, `path`, `workspace`, `project`, `projectid`), and rejects duplicates, excess params, or invalid values.
3. **Adapter-owned routes**: `isAdapterOwnedRoute(policyPath)` blocks direct proxying of session subroutes such as `prompt` and `message` before classification.
4. **Method guard for agent updates**: `proxy()` explicitly rejects non-`POST` requests to `/api/session/{id}/agent` with `405`.

## Verification

- Added [test/opencode-allowlist-1021.test.mjs](../../test/opencode-allowlist-1021.test.mjs) (zero external dependencies) covering `PROXY_ROUTE_TABLE` shape, acceptance of all allowlisted method/route pairs, and rejection of unallowlisted routes, wrong methods, and adapter-owned routes.
- `node --test test/opencode-allowlist-1021.test.mjs`: 3/3 passed.
- Existing `test/proxy-route-policy-588.integration.test.mjs` could not be executed in this worktree because `node_modules` (`typescript-legacy`) is not installed.

## Remaining Limitations

- Full request-body JSON schema validation beyond bounded body limits and route-level checks is not implemented in this minimal pass.
- Outer authentication and live runtime deployment configuration remain unverified in this worktree.
