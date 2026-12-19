import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  FAMILY_MIGRATION_INVENTORY,
  MIGRATION_GATE_STATUS,
  canRemoveLegacyFeature,
  getEntriesByPriority,
  getMigrationEntry
} from "../server/family-migration-inventory.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function readAppRegistryIds() {
  const src = fs.readFileSync(path.join(REPO_ROOT, "src/app-registry.ts"), "utf8");
  const match = src.match(/export const APP_IDS = \[([\s\S]*?)\] as const;/);
  assert.ok(match, "APP_IDS array must exist in src/app-registry.ts");
  return new Set(
    [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
  );
}

test("inventory contains all 10 Family responsibilities with unique ids", () => {
  assert.equal(FAMILY_MIGRATION_INVENTORY.length, 10);
  const ids = new Set(FAMILY_MIGRATION_INVENTORY.map((e) => e.id));
  assert.equal(ids.size, FAMILY_MIGRATION_INVENTORY.length);
});

test("priority 1 entries are terminal and git and prohibit legacy fallback", () => {
  const p1 = getEntriesByPriority(1).map((e) => e.id).sort();
  assert.deepEqual(p1, ["git", "terminal"]);

  for (const id of p1) {
    const entry = getMigrationEntry(id);
    assert.ok(entry);
    assert.equal(entry.allowLegacyFallback, false);
    assert.equal(entry.gateStatus, MIGRATION_GATE_STATUS.GATED);
    assert.ok(entry.blockers.length > 0);
  }
});

test("no entry permits automatic fallback to legacy privileged implementations", () => {
  for (const entry of FAMILY_MIGRATION_INVENTORY) {
    assert.equal(entry.allowLegacyFallback, false, `${entry.id} must not allow legacy fallback`);
  }
});

test("canRemoveLegacyFeature fails closed for gated, target_unready, and unknown ids", () => {
  for (const entry of FAMILY_MIGRATION_INVENTORY) {
    assert.equal(canRemoveLegacyFeature(entry.id), false, `${entry.id} is not ready for cutover`);
  }
  assert.equal(canRemoveLegacyFeature("does-not-exist"), false);
  assert.equal(canRemoveLegacyFeature(""), false);
});

test("all appRegistryIds in inventory exist in src/app-registry.ts", () => {
  const knownIds = readAppRegistryIds();
  for (const entry of FAMILY_MIGRATION_INVENTORY) {
    for (const appId of entry.appRegistryIds) {
      assert.ok(
        knownIds.has(appId),
        `${entry.id} references unknown app-registry id: ${appId}`
      );
    }
  }
});
