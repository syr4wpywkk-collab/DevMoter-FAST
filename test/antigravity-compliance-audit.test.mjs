import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { ANTIGRAVITY_INSTALL_URL, antigravityArgs } from "../server/antigravity-adapter.mjs";
import { antigravityAdapter } from "../server/setup/adapters/antigravity.mjs";

const auditDocUrl = new URL("../docs/audits/2026-12-19-antigravity-compliance-audit.md", import.meta.url);

test("Antigravity compliance audit doc records primary source, scope, and reuse table", async () => {
  const doc = await readFile(auditDocUrl, "utf8");
  assert.ok(doc.includes("#1058"));
  assert.ok(doc.includes(ANTIGRAVITY_INSTALL_URL));
  assert.ok(doc.includes("一次資料リンク"));
  assert.ok(doc.includes("再利用可否判断表"));
  assert.ok(doc.includes("--dangerously-skip-permissions"));
  assert.ok(doc.includes("ACP"));
  assert.ok(doc.includes("無効維持"));
});

test("Antigravity adapter keeps unverified/unsafe flags disabled and setup requires confirmation", () => {
  const args = antigravityArgs("hello");
  assert.equal(args.includes("--dangerously-skip-permissions"), false);
  assert.equal(antigravityAdapter.installSourceClass, "C");
  assert.equal(antigravityAdapter.installStatus, "confirmation-required");
});
