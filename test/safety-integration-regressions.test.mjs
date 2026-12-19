import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DICTIONARIES } from "../src/i18n-core.mjs";

test("dangerous Codex session approvals are downgraded to one-time", async () => {
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  assert.match(source, /commandRisk\.dangerous && decision === "acceptForSession"/);
  assert.match(source, /effectiveDecision = "accept"/);
  assert.match(source, /t\("codex\.approval\.highRiskDowngraded"\)/);
  assert.match(DICTIONARIES.en["codex.approval.highRiskDowngraded"], /High-risk commands can only be approved once/);
});

test("dangerous OpenCode always approvals are downgraded to once", async () => {
  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  assert.match(source, /commandRisk\.dangerous && reply === "always"/);
  assert.match(source, /effectiveReply = "once"/);
});

test("terminal UI does not execute remote CDN JavaScript", async () => {
  const source = await readFile(new URL("../src/control-center.ts", import.meta.url), "utf8");
  // No absolute URL in the terminal UI may point at a remote script host.
  const hosts = (source.match(/\bhttps?:\/\/[^\s"'`)<>]+/g) || []).map(url => {
    try { return new URL(url).hostname; } catch { return ""; }
  });
  assert.deepEqual(hosts.filter(host => host === "cdn.jsdelivr.net" || host.endsWith(".jsdelivr.net") || host === "unpkg.com"), []);
  assert.doesNotMatch(source, /import\(\s*["'`]https?:/);
  assert.doesNotMatch(source, /@vite-ignore/);
});
