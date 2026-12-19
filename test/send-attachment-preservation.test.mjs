import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const opencodeSource = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
const codexSource = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");

test("OpenCode keeps attachments and draft until /prompt acknowledgment", () => {
  const start = opencodeSource.indexOf("async function sendMessageUnlocked()");
  const end = opencodeSource.indexOf("function fileToDataUrl(", start);
  const sendPath = opencodeSource.slice(start, end);

  const apiCall = sendPath.indexOf("await api(");
  const clearBeforeApi = sendPath.indexOf("pendingAttachments = [];");
  assert.ok(apiCall !== -1, "expected await api() call in OpenCode sendMessageUnlocked");
  assert.ok(clearBeforeApi > apiCall, "pendingAttachments must not be cleared before await api() resolves");

  const promptClear = sendPath.indexOf('promptInput.value = "";');
  assert.ok(promptClear > apiCall, "promptInput.value must not be cleared before await api() resolves");

  const catchIdx = sendPath.indexOf("} catch (error) {", apiCall);
  assert.ok(clearBeforeApi < catchIdx, "pendingAttachments should be cleared in the success branch");
});

test("Codex keeps attachments and draft until turn/start acknowledgment", () => {
  const start = codexSource.indexOf("async function sendMessageUnlocked()");
  const end = codexSource.indexOf("async function interrupt()", start);
  const sendPath = codexSource.slice(start, end);

  const rpcCall = sendPath.indexOf('const result = await rpc<');
  const clearAttachments = sendPath.indexOf("pendingAttachments = [];");
  assert.ok(rpcCall !== -1, "expected await rpc() call in Codex sendMessageUnlocked");
  assert.ok(clearAttachments > rpcCall, "pendingAttachments must not be cleared before turn/start resolves");

  const promptClear = sendPath.indexOf('promptInput.value = "";');
  assert.ok(promptClear > rpcCall, "promptInput.value must not be cleared before turn/start resolves");

  const catchIdx = sendPath.indexOf("} catch (error) {", rpcCall);
  assert.ok(clearAttachments < catchIdx, "pendingAttachments should be cleared in the success branch");
});

test("Codex send-failure restore persists restored attachments via drafts.capture()", () => {
  const start = codexSource.indexOf("function addCodexSendFailure(");
  const end = codexSource.indexOf("function addMcpToolResult(", start);
  const failureUi = codexSource.slice(start, end);

  assert.match(
    failureUi,
    /pendingAttachments = retryDraft\.attachments\.map\(item => \(\{ \.\.\.item \}\)\);[\s\S]*?drafts\.capture\(\);/
  );
});
