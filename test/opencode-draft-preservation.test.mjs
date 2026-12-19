import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("OpenCode sendMessageUnlocked preserves draft until prompt acceptance is confirmed", async () => {
  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function sendMessageUnlocked()");
  assert.ok(start > 0, "sendMessageUnlocked should exist");

  const body = source.slice(start, source.indexOf("\n  function fileToDataUrl", start));
  const apiCallIndex = body.indexOf("/prompt`");
  const clearIndex = body.indexOf('promptInput.value = ""');
  const catchIndex = body.indexOf("} catch (error) {", apiCallIndex);

  assert.ok(apiCallIndex > 0, "prompt POST call should exist");
  assert.ok(clearIndex > apiCallIndex, "promptInput must not be cleared before prompt POST resolves");
  assert.ok(clearIndex < catchIndex, "promptInput should be cleared in the success branch after acceptance");

  const beforeApi = body.slice(0, apiCallIndex);
  assert.ok(!beforeApi.includes('promptInput.value = ""'), "draft must stay intact before api() resolves");
  assert.ok(!beforeApi.includes("pendingAttachments = []"), "attachments must stay intact before api() resolves");
  assert.ok(!beforeApi.includes("selectedContextRefs = []"), "context refs must stay intact before api() resolves");
  assert.ok(beforeApi.includes("drafts.capture()"), "draft should be persisted before sending");

  const afterApi = body.slice(apiCallIndex, catchIndex);
  assert.ok(afterApi.includes("promptInput.value === savedText"), "success clear should not clobber newer edits");
  assert.ok(afterApi.includes("drafts.capture()"), "draft should be updated after acceptance");

  const catchBlock = body.slice(catchIndex);
  assert.ok(catchBlock.includes("promptInput.value = savedText"), "failure branch restores draft if composer is empty");
  assert.ok(catchBlock.includes("drafts.capture()"), "failure branch persists draft state");
});
