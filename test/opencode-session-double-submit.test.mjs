import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");

test("createSession deduplicates concurrent requests and disables new-session buttons while in flight", () => {
  assert.match(source, /let createSessionPromise:\s*Promise<string \| null>\s*\|\s*null\s*=\s*null;/);
  assert.match(
    source,
    /function createSession\(\):\s*Promise<string \| null>\s*\{[\s\S]*?if \(createSessionPromise\) return createSessionPromise;[\s\S]*?newSessionSide\.disabled = true;[\s\S]*?newSessionTop\.disabled = true;[\s\S]*?createSessionPromise = createSessionUnlocked\(\)\.finally\(\(\) => \{[\s\S]*?createSessionPromise = null;[\s\S]*?newSessionSide\.disabled = !online;[\s\S]*?newSessionTop\.disabled = !online;[\s\S]*?\}\);[\s\S]*?return createSessionPromise;[\s\S]*?\}/
  );
  assert.match(source, /async function createSessionUnlocked\(\)/);
});

test("sendMessage guards concurrent submissions with submitInFlight and disables send button", () => {
  assert.match(source, /let submitInFlight = false;/);
  assert.match(
    source,
    /async function sendMessage\(\)\s*\{[\s\S]*?if \(submitInFlight\) return;[\s\S]*?submitInFlight = true;[\s\S]*?send\.disabled = true;[\s\S]*?try\s*\{[\s\S]*?await sendMessageUnlocked\(\);[\s\S]*?\}\s*finally\s*\{[\s\S]*?submitInFlight = false;[\s\S]*?send\.disabled = !online \|\| executionState === "reconnecting";[\s\S]*?\}/
  );
});
