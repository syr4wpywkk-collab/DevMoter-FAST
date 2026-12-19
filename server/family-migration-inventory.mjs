/**
 * Phase 0 Family duplication inventory and migration gate (Issue #982).
 *
 * Tracks each FAST responsibility that overlaps with a canonical DevMoter Family
 * product. Removal of any legacy privileged implementation is fail-closed: it is
 * forbidden until the target product satisfies its auth, ownership, API contract,
 * and verification gates. If a target product is unreachable, callers must fail
 * closed rather than falling back to a removed or legacy privileged path.
 */

export const MIGRATION_GATE_STATUS = Object.freeze({
  GATED: "gated",
  TARGET_UNREADY: "target_unready",
  READY_FOR_CUTOVER: "ready_for_cutover",
  REMOVED: "removed"
});

export const FAMILY_MIGRATION_INVENTORY = Object.freeze([
  Object.freeze({
    id: "terminal",
    priority: 1,
    phase: 1,
    responsibility: "Terminal/PTY/WebSocket/session management",
    ownerProduct: "DevMoter-Terminal",
    appRegistryIds: Object.freeze(["terminal"]),
    legacyServerModules: Object.freeze(["server/terminal-manager.mjs"]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Terminal owner-filter and claim authorization fixes (PR #100)",
      "Standalone DevMoter-Terminal UI and verification gate (#101 / #111)"
    ]),
    preserveInFast: Object.freeze([
      "Shared CLI launch helpers used by AI chat bridges"
    ])
  }),
  Object.freeze({
    id: "git",
    priority: 1,
    phase: 1,
    responsibility: "Git/GitHub repository operations, diff, and review",
    ownerProduct: "DevMoter-Git",
    appRegistryIds: Object.freeze(["git", "review"]),
    legacyServerModules: Object.freeze(["server/git-workspace.mjs", "server/github.mjs"]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Standalone DevMoter-Git UI and integration contract verification"
    ]),
    preserveInFast: Object.freeze([
      "GitHub OAuth sign-in unrelated to repository operations",
      "Project operations required by AI agents"
    ])
  }),
  Object.freeze({
    id: "knowledge",
    priority: 2,
    phase: 2,
    responsibility: "Notes and project knowledge",
    ownerProduct: "DevMoter-Knowledge",
    appRegistryIds: Object.freeze(["knowledge"]),
    legacyServerModules: Object.freeze([]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Shared UI and authorization verification in DevMoter-Knowledge"
    ]),
    preserveInFast: Object.freeze([])
  }),
  Object.freeze({
    id: "office-math",
    priority: 2,
    phase: 2,
    responsibility: "Office editing and math engine calculations",
    ownerProduct: "devmoter-office / rust-math-engine",
    appRegistryIds: Object.freeze(["office"]),
    legacyServerModules: Object.freeze([]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "DOCX parity, UI, and calculation contract verification"
    ]),
    preserveInFast: Object.freeze([])
  }),
  Object.freeze({
    id: "browser",
    priority: 3,
    phase: 3,
    responsibility: "Browser and preview automation",
    ownerProduct: "DevMoter-Browser",
    appRegistryIds: Object.freeze(["browser"]),
    legacyServerModules: Object.freeze([
      "server/browser-api.mjs",
      "server/browser-session.mjs",
      "server/browser-websocket.mjs"
    ]),
    gateStatus: MIGRATION_GATE_STATUS.TARGET_UNREADY,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Standalone DevMoter-Browser implementation not yet built"
    ]),
    preserveInFast: Object.freeze([])
  }),
  Object.freeze({
    id: "vault",
    priority: 3,
    phase: 3,
    responsibility: "Secret store and broker",
    ownerProduct: "DevMoter-Vault / Security Agent",
    appRegistryIds: Object.freeze([]),
    legacyServerModules: Object.freeze([]),
    gateStatus: MIGRATION_GATE_STATUS.TARGET_UNREADY,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Standalone DevMoter-Vault encrypted storage and broker contract not yet built",
      "Migration and key-rotation policy to eliminate new plaintext API key storage"
    ]),
    preserveInFast: Object.freeze([])
  }),
  Object.freeze({
    id: "auth-audit",
    priority: 3,
    phase: 3,
    responsibility: "Shared authentication, authorization, and audit",
    ownerProduct: "HOME / Security Agent",
    appRegistryIds: Object.freeze([]),
    legacyServerModules: Object.freeze([
      "server/auth.mjs",
      "server/auth-guard.mjs",
      "server/auth-audit.mjs"
    ]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Shared contract and fail-closed behavior verification"
    ]),
    preserveInFast: Object.freeze([
      "Authenticated Family API client"
    ])
  }),
  Object.freeze({
    id: "base",
    priority: 3,
    phase: 3,
    responsibility: "Shared data management",
    ownerProduct: "DevMoter-Base",
    appRegistryIds: Object.freeze([]),
    legacyServerModules: Object.freeze([]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Target data migration contract verification"
    ]),
    preserveInFast: Object.freeze([])
  }),
  Object.freeze({
    id: "agent",
    priority: 3,
    phase: 3,
    responsibility: "Autonomous agents, fleet, and orchestration",
    ownerProduct: "DevMoter-Agent",
    appRegistryIds: Object.freeze(["agents"]),
    legacyServerModules: Object.freeze([
      "server/agent-run-api.mjs",
      "server/agent-run-registry.mjs",
      "server/agent-run-service.mjs"
    ]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Feature parity check and execution/approval boundary preservation"
    ]),
    preserveInFast: Object.freeze([
      "Chat approval display and status indicators"
    ])
  }),
  Object.freeze({
    id: "home",
    priority: 3,
    phase: 3,
    responsibility: "HOME launcher and global dashboard",
    ownerProduct: "Devmoter-HOME",
    appRegistryIds: Object.freeze(["mission-control"]),
    legacyServerModules: Object.freeze([]),
    gateStatus: MIGRATION_GATE_STATUS.GATED,
    allowLegacyFallback: false,
    blockers: Object.freeze([
      "Cross-product deep links and integration navigation verification"
    ]),
    preserveInFast: Object.freeze([])
  })
]);

const INVENTORY_BY_ID = new Map(FAMILY_MIGRATION_INVENTORY.map((entry) => [entry.id, entry]));

export function getMigrationEntry(id) {
  return INVENTORY_BY_ID.get(id) ?? null;
}

/**
 * Fail-closed removal gate: only returns true once an entry has been explicitly
 * marked ready_for_cutover after its owner product passes verification.
 */
export function canRemoveLegacyFeature(id) {
  const entry = getMigrationEntry(id);
  if (!entry) return false;
  return entry.gateStatus === MIGRATION_GATE_STATUS.READY_FOR_CUTOVER;
}

export function getEntriesByPriority(priority) {
  return FAMILY_MIGRATION_INVENTORY.filter((entry) => entry.priority === priority);
}
