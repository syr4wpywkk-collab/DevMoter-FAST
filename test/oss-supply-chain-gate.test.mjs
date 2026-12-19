import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateScannerResults,
  evaluateOssGate,
  evaluateSpdxPolicy,
  parseSpdxExpression,
  validateLedgerEntry,
  validateVulnerabilityException,
} from "../scripts/oss-supply-chain-gate.mjs";

const VALID_SHA = "a".repeat(40);
const VALID_SHA256 = "b".repeat(64);
const NOW = new Date("2026-12-19T00:00:00Z");

function makeAdoptedEntry(overrides = {}) {
  return {
    id: "FAST-111",
    status: "adopted",
    canonicalUrl: "https://github.com/google/osv-scanner",
    packageName: "osv-scanner",
    version: "1.9.0",
    commitSha: VALID_SHA,
    sha256: VALID_SHA256,
    shaApproved: true,
    spdx: "Apache-2.0",
    rationale: "Lockfile vulnerability scanning",
    approvedBy: "security-reviewer",
    approvedAt: "2026-12-01T00:00:00Z",
    distributionScope: "ci-only",
    paths: ["scripts/"],
    ...overrides,
  };
}

function makeBaseGateInput(overrides = {}) {
  return {
    now: NOW,
    ledger: [makeAdoptedEntry()],
    lockfile: {
      packages: {
        "": { name: "devmoter-fast" },
        "node_modules/marked": { name: "marked", license: "MIT" },
      },
    },
    sbom: {
      components: [{ name: "marked", version: "18.2.1" }],
    },
    scannerResults: [
      { tool: "osv-scanner", status: "ok", findings: [] },
      { tool: "grype", status: "ok", findings: [] },
      { tool: "trivy", status: "ok", findings: [] },
      { tool: "gitleaks", status: "ok", findings: [] },
    ],
    exceptions: [],
    ...overrides,
  };
}

test("SPDX parser handles compound expressions and rejects invalid/ambiguous syntax", () => {
  assert.equal(parseSpdxExpression("MIT").type, "ID");
  assert.equal(parseSpdxExpression("Apache-2.0 OR MPL-2.0").type, "OR");
  assert.equal(parseSpdxExpression("(MIT AND Apache-2.0)").type, "AND");
  assert.equal(parseSpdxExpression("Apache-2.0 WITH LLVM-exception").type, "WITH");

  assert.throws(() => parseSpdxExpression(""), /missing/);
  assert.throws(() => parseSpdxExpression("(MIT"), /unbalanced/);
  assert.throws(() => parseSpdxExpression("MIT Apache-2.0"), /ambiguous/);

  assert.equal(evaluateSpdxPolicy("MIT").ok, true);
  assert.equal(evaluateSpdxPolicy("Apache-2.0 OR Proprietary").ok, true);
  assert.equal(evaluateSpdxPolicy("MIT AND GPL-3.0-only").ok, false);
  assert.equal(evaluateSpdxPolicy("Commercial").ok, false);
});

test("gate passes on a valid baseline input", () => {
  const res = evaluateOssGate(makeBaseGateInput());
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  assert.equal(res.summary.adoptedCount, 1);
  assert.equal(res.summary.sbomComponentCount, 1);
});

test("candidate entry is kept separate from adopted count", () => {
  const candidate = makeAdoptedEntry({
    id: "FAST-113",
    status: "candidate",
    packageName: "syft",
    approvedBy: undefined,
    approvedAt: undefined,
  });
  const res = evaluateOssGate(makeBaseGateInput({ ledger: [makeAdoptedEntry(), candidate] }));
  assert.equal(res.ok, true);
  assert.equal(res.summary.adoptedCount, 1);
  assert.ok(res.warnings.some((w) => w.includes("FAST-113")));
});

test("fails on unapproved SHA fixture", () => {
  const res = evaluateOssGate(
    makeBaseGateInput({ ledger: [makeAdoptedEntry({ shaApproved: false })] }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("unapproved SHA")));
});

test("fails on missing license fixture", () => {
  const res = evaluateOssGate(
    makeBaseGateInput({
      lockfile: {
        packages: {
          "": { name: "devmoter-fast" },
          "node_modules/unknown-pkg": { name: "unknown-pkg" },
        },
      },
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("missing license")));
});

test("fails on forbidden directory fixture", () => {
  const res = evaluateOssGate(
    makeBaseGateInput({
      ledger: [makeAdoptedEntry({ paths: ["hermes-agent/vendor/foo"] })],
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("forbidden path")));
});

test("fails on out-of-policy transitive dependency fixture", () => {
  const res = evaluateOssGate(
    makeBaseGateInput({
      lockfile: {
        packages: {
          "": { name: "devmoter-fast" },
          "node_modules/bad-trans": { name: "bad-trans", license: "GPL-3.0-only" },
        },
      },
    }),
  );
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("disallowed SPDX")));
});

test("fails on missing SBOM fixture", () => {
  const res = evaluateOssGate(makeBaseGateInput({ sbom: null }));
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes("SBOM is missing")));
});

test("fails on scanner failure or partial inspection and redacts gitleaks secrets", () => {
  const failRes = evaluateOssGate(
    makeBaseGateInput({
      scannerResults: [{ tool: "osv-scanner", status: "error" }],
    }),
  );
  assert.equal(failRes.ok, false);
  assert.ok(failRes.errors.some((e) => e.includes("did not succeed")));

  const partialRes = aggregateScannerResults([
    { tool: "trivy", status: "ok", partial: true, findings: [] },
  ]);
  assert.equal(partialRes.ok, false);
  assert.ok(partialRes.errors.some((e) => e.includes("partial")));

  const gitleaksRes = aggregateScannerResults([
    {
      tool: "gitleaks",
      status: "ok",
      findings: [{ ruleId: "generic-api-key", file: "a.env", secret: "REAL_SECRET_VALUE" }],
    },
  ]);
  assert.equal(gitleaksRes.ok, true);
  assert.equal(gitleaksRes.findings[0].secret, "[REDACTED]");
  assert.equal(JSON.stringify(gitleaksRes).includes("REAL_SECRET_VALUE"), false);
});

test("blocks re-fetching protected OS packages (shadcn/radix/cmdk/Playwright)", () => {
  for (const pkg of ["shadcn", "@radix-ui/react-dialog", "cmdk", "playwright"]) {
    const res = validateLedgerEntry(makeAdoptedEntry({ packageName: pkg, refetch: true }));
    assert.equal(res.ok, false, `expected ${pkg} re-fetch to fail`);
    assert.ok(res.errors.some((e) => e.includes("forbidden")));
  }
});

test("validates vulnerability exceptions for expiry, impact, compensating control, and independent approver", () => {
  const valid = validateVulnerabilityException(
    {
      id: "CVE-2026-0001",
      impact: "CI-only dev dependency",
      compensatingControl: "Network isolated runner",
      requestedBy: "dev-a",
      independentApprover: "sec-b",
      expiresAt: "2027-01-15T00:00:00Z",
    },
    NOW,
  );
  assert.equal(valid.ok, true);

  const expired = validateVulnerabilityException(
    {
      id: "CVE-2026-0002",
      impact: "low",
      compensatingControl: "none",
      independentApprover: "sec-b",
      expiresAt: "2026-12-01T00:00:00Z",
    },
    NOW,
  );
  assert.equal(expired.ok, false);
  assert.ok(expired.errors.some((e) => e.includes("expired")));

  const selfApproved = validateVulnerabilityException(
    {
      id: "CVE-2026-0003",
      impact: "low",
      compensatingControl: "sandbox",
      requestedBy: "dev-a",
      independentApprover: "dev-a",
      expiresAt: "2027-01-15T00:00:00Z",
    },
    NOW,
  );
  assert.equal(selfApproved.ok, false);
  assert.ok(selfApproved.errors.some((e) => e.includes("independent")));
});
