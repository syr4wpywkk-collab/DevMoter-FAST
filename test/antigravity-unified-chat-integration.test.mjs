import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const antigravityTs = await readFile(new URL("../src/antigravity.ts", import.meta.url), "utf8");
const mainTs = await readFile(new URL("../src/main.ts", import.meta.url), "utf8");
const featureFlagsMjs = await readFile(new URL("../src/feature-flags.mjs", import.meta.url), "utf8");
const surfaceNavMjs = await readFile(new URL("../src/surface-navigation.mjs", import.meta.url), "utf8");
const homeTs = await readFile(new URL("../src/home.ts", import.meta.url), "utf8");
const adapterMjs = await readFile(new URL("../server/antigravity-adapter.mjs", import.meta.url), "utf8");

test("AG-18 send & streaming contract: posts structured chat payload and parses NDJSON events", () => {
  assert.ok(antigravityTs.includes('fetch("/api/antigravity/chat"'), "sends prompts to /api/antigravity/chat");
  for (const field of [
    "projectId: project.id",
    "prompt,",
    "runId: run.runId",
    "conversationId: chat.conversationId",
    "model: selectedModel || null",
    "mode: selectedMode || null",
    "effort: selectedEffort || null"
  ]) {
    assert.ok(antigravityTs.includes(field), `chat request includes ${field}`);
  }
  assert.match(antigravityTs, /if \(!RUN_ID\.test\(run\.runId\)\)/, "validates runId format before sending");

  for (const eventType of ['event.type === "session"', 'event.type === "delta"', 'event.type === "tool"', 'event.type === "done"', 'event.type === "error"']) {
    assert.ok(antigravityTs.includes(eventType), `NDJSON stream handles ${eventType}`);
  }
  assert.ok(antigravityTs.includes("ndjson.flush()"), "flushes trailing NDJSON buffer");
});

test("AG-18 error & cancel contract: preserves partial text and surfaces error codes", () => {
  assert.ok(antigravityTs.includes('fetch("/api/antigravity/chat/cancel"'), "cancels active run via /api/antigravity/chat/cancel");
  assert.ok(antigravityTs.includes('run.text ? [{ role: "assistant", text: run.text }] : []'), "preserves partial streamed assistant text on error/cancel");
  assert.ok(antigravityTs.includes("translateServerMessage(streamError.error)"), "translates stream error messages");
  assert.ok(antigravityTs.includes("code: streamError.code"), "preserves stream error code");
  assert.ok(antigravityTs.includes('t("antigravity.connectionClosed")'), "handles unexpected stream close");
});

test("AG-18 approval & permission boundary: no bypass flag in UI and adapter blocks skip-permissions", () => {
  assert.ok(!antigravityTs.includes("dangerously-skip-permissions"), "UI never references permission bypass flag");
  assert.ok(!antigravityTs.includes("sandbox"), "UI does not expose sandbox bypass control");
  assert.ok(adapterMjs.includes('args.includes("--dangerously-skip-permissions")'), "adapter checks for permission bypass flag");
  assert.ok(adapterMjs.includes('"permission_bypass_blocked"'), "adapter blocks permission bypass with explicit code");
  assert.ok(adapterMjs.includes('"permission_denied"'), "adapter maps denied tool approvals to permission_denied");
});

test("AG-18 unified UI switching: main, feature flags, surface navigation, and HOME wire Antigravity", () => {
  assert.ok(mainTs.includes('mountAntigravityChat(antigravityMount,'), "main.ts mounts Antigravity chat");
  assert.ok(mainTs.includes('antigravityView.classList.toggle("hidden", resolved !== "antigravity")'), "main.ts toggles antigravityView visibility");
  assert.ok(mainTs.includes('document.body.classList.toggle("antigravity-mode", resolved === "antigravity")'), "main.ts toggles antigravity-mode body class");
  assert.ok(mainTs.includes('if (resolved === "antigravity") void antigravityRemote.refresh()'), "main.ts refreshes Antigravity on switch");
  assert.ok(mainTs.includes('new CustomEvent("devmoter:backend-changed", { detail: { backend: resolved } })'), "main.ts notifies backend switch");

  assert.ok(featureFlagsMjs.includes('"antigravity"'), "feature-flags.mjs lists antigravity as a chat backend");
  assert.ok(surfaceNavMjs.includes('"antigravity"'), "surface-navigation.mjs includes antigravity surface");
  assert.ok(homeTs.includes('"antigravity"'), "home.ts includes antigravity app entry");
  assert.ok(homeTs.includes("backends.antigravity?.online"), "home.ts shows antigravity health status");
});
