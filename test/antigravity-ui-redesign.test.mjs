import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/antigravity.ts", import.meta.url), "utf8");
const css = await readFile(new URL("../src/antigravity.css", import.meta.url), "utf8");
const server = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
const adapter = await readFile(new URL("../server/antigravity-adapter.mjs", import.meta.url), "utf8");
const workspaceNavCss = await readFile(new URL("../src/unified-workspace-nav.css", import.meta.url), "utf8");

test("Antigravity uses a hamburger left rail for workspace and history, not top-bar controls", () => {
  assert.match(source, /data-agy-menu data-agy-history/);
  const rail = source.slice(source.indexOf('<aside class="agy-rail"'), source.indexOf("</aside>", source.indexOf('<aside class="agy-rail"')));
  assert.ok(rail.includes("data-agy-project-list"), "workspace/project switching lives in the rail");
  assert.ok(rail.includes("data-agy-history-list"), "history lives in the rail");
  assert.ok(rail.indexOf("data-agy-project-list") < rail.indexOf("data-agy-history-list"), "workspace choices precede history");
  assert.ok(rail.includes("data-agy-app-menu"), "rail preserves access to the global workspace menu");
  assert.ok(source.includes("devmoter:open-workspace-nav"), "rail can reopen global workspace navigation");
  assert.ok(workspaceNavCss.includes("body.dm-task-first-enabled.antigravity-mode .dm-task-first-nav:not(.menu-open)"), "the duplicate floating workspace hamburger is hidden on Antigravity");
  assert.ok(!source.includes("agy-config"), "old top configuration row is gone");
  assert.ok(!source.includes("<select"), "native select boxes are not used");
  assert.ok(!source.includes("sandbox"), "sandbox control and client flag are absent");
});

test("composer contains plus actions, compact model chip, status, and send in ChatGPT order", () => {
  const formOpen = source.indexOf('<form class="agy-composer"');
  const formEnd = source.indexOf("</form>", formOpen);
  const form = source.slice(formOpen, formEnd);
  for (const marker of ["data-agy-input", "data-agy-plus", "data-agy-model-chip", "data-agy-status", "data-agy-send"]) {
    assert.ok(form.includes(marker), `composer has ${marker}`);
  }
  const order = ["data-agy-plus", "data-agy-model-chip", "data-agy-status", "data-agy-send"].map(marker => form.indexOf(marker));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(source.includes("data-agy-plus-menu"), "plus button opens an action menu");
  assert.ok(source.includes("data-agy-plugins-open"), "plus menu exposes plugins");
  assert.ok(source.includes("data-agy-model-picker"), "chip opens model/mode/effort picker");
  assert.ok(source.includes('model: selectedModel || null'), "composer state still sends model");
  assert.ok(source.includes('mode: selectedMode || null'), "composer state still sends mode");
  assert.ok(source.includes('effort: selectedEffort || null'), "composer state still sends effort");
});

test("empty state has status, examples, and plugin panel fallback; server exposes plugin list", () => {
  assert.ok(source.includes("data-agy-empty-health"), "empty state includes connection status");
  assert.equal((source.match(/<button type="button" data-agy-example>/g) || []).length, 3, "three tappable examples render");
  assert.ok(source.includes("agy-plugin-raw"), "unparseable plugin output has a raw preformatted view");
  assert.ok(server.includes('url.pathname === "/api/antigravity/plugins"'), "plugin list endpoint is wired");
  assert.ok(adapter.includes('["plugin", "list"]'), "plugin list uses fixed argv");
  assert.ok(!adapter.includes('["plugin", "install"]') && !adapter.includes('["plugin", "uninstall"]'), "no plugin management actions were added");
});

test("stylesheet implements overlay rail, bottom safe-area composer, keyboard inset, and no legacy controls", () => {
  assert.match(css, /\.agy-rail:not\(\[hidden\]\)[\s\S]*position: absolute/);
  assert.match(css, /width: min\(88vw, 360px\)/);
  assert.match(css, /env\(safe-area-inset-bottom\) \+ var\(--dm-keyboard-inset, 0px\)/);
  assert.match(css, /@media \(max-width: 520px\)/);
  assert.match(css, /\.agy-composer textarea \{ font-size: max\(16px, var\(--font-size-body\)\); \}/);
  assert.match(css, /\.agy-cancel \{ min-height: 44px; \}/);
  assert.ok(!css.includes("min(calc(100vw - var(--space-8)), 260px)"), "plus menu sizes to containing block, not 100vw");
  assert.match(css, /\.agy-model-chip/);
  assert.match(css, /\.agy-plugin-raw/);
  assert.ok(!css.includes("agy-config"), "old configuration grid styles are removed");
  assert.ok(!css.includes("sandbox"), "sandbox styles are removed");
});
