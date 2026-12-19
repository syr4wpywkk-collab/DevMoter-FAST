import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  DEFAULT_PACKAGE_JSON_PATH,
  checkPackageJsonAgainstLedger,
  loadLedger,
  validateLedgerCounts,
} from "../scripts/fx10-gate.mjs";

test("FX10 ledger reconciles exact 12+37+1+8=58 counts and leaves all unapproved", () => {
  const ledger = loadLedger();
  const result = validateLedgerCounts(ledger);
  assert.equal(result.ok, true, result.errors.join("\n"));
  assert.deepEqual(result.counts, { COND: 12, ALT: 37, HOLD: 1, EXCLUDE: 8, total: 58 });
  for (const entry of ledger.candidates) {
    assert.equal(entry.approved, false, `Candidate ${entry.id} must remain unapproved`);
  }
});

test("current repository package.json passes FX10 exclusion gate", () => {
  const ledger = loadLedger();
  const pkgJson = JSON.parse(fs.readFileSync(DEFAULT_PACKAGE_JSON_PATH, "utf8"));
  const result = checkPackageJsonAgainstLedger(pkgJson, ledger);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("FX10 gate rejects commercial/cloud packages", () => {
  const ledger = loadLedger();
  const result = checkPackageJsonAgainstLedger(
    { dependencies: { "dockview-enterprise": "1.0.0", "@copilotkit/cloud": "1.0.0" } },
    ledger,
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("dockview-enterprise")));
  assert.ok(result.errors.some((e) => e.includes("@copilotkit/cloud")));
});

test("FX10 gate rejects unapproved COND/HOLD/EXCLUDE packages", () => {
  const ledger = loadLedger();
  const result = checkPackageJsonAgainstLedger(
    { dependencies: { "prom-client": "15.0.0", "axe-core": "4.0.0", electron: "30.0.0" } },
    ledger,
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes("087 prom-client")));
  assert.ok(result.errors.some((e) => e.includes("108 axe-core")));
  assert.ok(result.errors.some((e) => e.includes("091 Electron")));
});

test("FX10 gate rejects simultaneous alternatives in the same category", () => {
  const ledger = loadLedger();
  const result = checkPackageJsonAgainstLedger(
    { devDependencies: { vitest: "2.0.0", jest: "29.0.0" } },
    ledger,
  );
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('Simultaneous alternatives forbidden in category "test"')));
});
