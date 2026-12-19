import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DICTIONARIES } from "../src/i18n-core.mjs";

const EXPECTED_APPS = [
  "chat", "antigravity", "projects", "mission-control", "knowledge", "prompts", "git", "review", "agents",
  "sessions", "browser", "automation", "developer-workflows"
];

async function source(path) {
  return readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
}

test("App Registry has unique fixed IDs and all initial Apps", async () => {
  const registry = await source("app-registry.ts");
  const ids = [...registry.matchAll(/\{ id: "([a-z-]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), [...EXPECTED_APPS].sort());
  assert.match(registry, /export const APP_IDS = \[/);
  assert.match(registry, /export function isAppId\(value: unknown\): value is AppId/);
  for (const systemOnly of ["trusted-devices", "passkeys", "api-vault", "safety", "diagnostics", "notifications", "settings"]) {
    assert.ok(!ids.includes(systemOnly), systemOnly);
  }
});

test("Knowledge is a real app, Browser is a truthful preview and System entries stay separate", async () => {
  const [registry, shell] = await Promise.all([source("app-registry.ts"), source("app-shell.ts")]);
  assert.match(registry, /id: "knowledge"[^\n]+availability: "available", launchKind: "feature" \}/);
  assert.ok(shell.includes('case "knowledge": window.dispatchEvent(new CustomEvent("devmoter:open-knowledge")); break;'));
  assert.match(registry, /id: "browser"[^\n]+availability: "preview"[^\n]+previewMessage: "Browser does not have a separate app surface/);
  // System entries (Vault, devices, notifications…) live in Settings, reached from the ☰ menu.
  const nav = await source("unified-workspace-nav.ts");
  assert.ok(nav.includes("data-workspace-settings"));
  assert.ok(!registry.includes('title: "Settings"'));
});

test("Home cards are rendered from the Registry with accessible availability state", async () => {
  const home = await source("home.ts");
  assert.ok(home.includes("APP_REGISTRY.find(app => app.id === id)"), "canonical registry supplies each home app");
  assert.ok(home.includes("button.dataset.homeApp = app.id;"), "allowlisted DOM cards");
  assert.ok(home.includes('button.setAttribute("aria-label",'), "cards remain named for screen readers");
  assert.ok(home.includes('button.setAttribute("aria-disabled", "true");'), "previews are explicitly identified");
  assert.ok(home.includes('if (app.availability === "unavailable") button.disabled = true;'));
  assert.ok(home.includes("options.onPreviewApp(app.id, homePreviewMessage(app))"), "preview must not launch a fake app");
  assert.ok(home.includes('return tApp(app.id, "previewMessage") || app.previewMessage ||'), "untranslated registry copy remains a fallback only");
  assert.ok(home.includes("options.onLaunchApp(app.id)"), "available apps delegate to the real shell");
});

test("Shell launches are fixed allowlisted behavior", async () => {
  const shell = await source("app-shell.ts");
  assert.ok(shell.includes("getAppDefinition(id)"));
  assert.ok(!shell.includes("data-shell-app="));
  assert.ok(shell.includes('if (!isAppId(id)) throw new Error(t("shell.appUnregistered"))'));
  assert.equal(DICTIONARIES.en["shell.appUnregistered"], "This app is not registered.");
  assert.ok(
    DICTIONARIES.ja["shell.appUnregistered"] &&
      DICTIONARIES["zh-Hans"]["shell.appUnregistered"] &&
      DICTIONARIES["zh-Hant"]["shell.appUnregistered"]
  );
  assert.ok(!shell.includes('case "terminal":'), "terminal moved to a standalone product");
  assert.ok(!shell.includes('case "office":'), "office moved to a standalone product");
  assert.ok(shell.includes('case "git": clickExisting(".pocket-git-trigger")'));
  assert.ok(shell.includes('case "review": clickExisting("#wfLaunch")'));
  assert.ok(!shell.includes('terminal: () =>'));
  assert.ok(!shell.includes('projects: () =>'));
});

test("Home delegates all available App launches to the fixed shell allowlist", async () => {
  const [main, shell, navigationTests, shellTests] = await Promise.all([
    readFile(new URL("../src/main.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/app-shell.ts", import.meta.url), "utf8"),
    readFile(new URL("surface-navigation.test.mjs", import.meta.url), "utf8"),
    readFile(new URL("unified-feature-shell.test.mjs", import.meta.url), "utf8")
  ]);
  assert.ok(main.includes('new CustomEvent("devmoter:launch-app", { detail: { id } })'));
  assert.ok(shell.includes('window.addEventListener("devmoter:launch-app"'));
  for (const launched of [
    'case "chat":', 'case "antigravity":', 'case "projects":', 'case "mission-control":', 'case "git":',
    'case "review":', 'case "agents":', 'case "sessions":',
    'case "automation":', 'case "developer-workflows":'
  ]) assert.ok(shell.includes(launched), launched);
  // Home is reached from the workspace brand button (the old sidebar Home link was removed with the tab bar).
  assert.ok(shellTests.includes('[data-workspace-home]")!.addEventListener("click", goHome)'));
  assert.ok(shellTests.includes("actions\\.openHome"), "the shell test pins goHome → actions.openHome");
  assert.ok(navigationTests.includes("Home to surface to Home updates Back and Forward"));
});
