import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const AUDIT_DOC = path.join(ROOT, "docs/audits/2026-12-03-codex-app-server-audit-1000.md");

const EXPECTED_IDS = [
  ...Array.from({ length: 15 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`),
  ...Array.from({ length: 8 }, (_, i) => `F${String(i + 1).padStart(2, "0")}`),
  ...Array.from({ length: 9 }, (_, i) => `I${String(i + 1).padStart(2, "0")}`),
];

const P0_GATE_IDS = ["C01", "C02", "C03", "C04", "C05", "C06", "C07"];

test("audit doc #1000 tracks all 32 items and P0 gate", () => {
  assert.ok(fs.existsSync(AUDIT_DOC), "audit tracking doc should exist");
  const content = fs.readFileSync(AUDIT_DOC, "utf8");

  assert.match(content, /Release Gate Status\*\*:\s*\*\*HOLD\*\*/);

  for (const id of EXPECTED_IDS) {
    assert.ok(
      content.includes(`| ${id} |`),
      `tracking matrix should contain row for ${id}`,
    );
  }

  const p0Section = content.split("## P0 Release Gate")[1]?.split("## Tracking Matrix")[0] ?? "";
  for (const id of P0_GATE_IDS) {
    assert.ok(
      p0Section.includes(`\`${id}\``),
      `P0 release gate section should list ${id}`,
    );
  }

  const testRefs = new Set([...content.matchAll(/`(test\/[^`]+\.test\.mjs)`/g)].map((m) => m[1]));
  assert.ok(testRefs.size > 0, "audit doc should reference existing codex tests");
  for (const relPath of testRefs) {
    assert.ok(
      fs.existsSync(path.join(ROOT, relPath)),
      `referenced test file should exist: ${relPath}`,
    );
  }
});
