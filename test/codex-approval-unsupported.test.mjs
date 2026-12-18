import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { CodexBridge } from "../server/codex-bridge.mjs";

function fakeChild() {
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

const readyCli = async () => ({ resolvedPath: "codex" });

function collectStdinMessages(child) {
  const messages = [];
  let buffer = "";
  child.stdin.setEncoding("utf8");
  child.stdin.on("data", chunk => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) messages.push(JSON.parse(line));
      newlineIndex = buffer.indexOf("\n");
    }
  });
  return messages;
}

async function waitFor(predicate, { timeoutMs = 1_000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error("Timed out waiting for condition");
}

async function startFakeBridge(options = {}) {
  const child = fakeChild();
  const sent = collectStdinMessages(child);
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => child,
    ...options
  });

  const startPromise = bridge.start();
  const initMsg = await waitFor(() => sent.find(msg => msg.method === "initialize"));
  child.stdout.write(`${JSON.stringify({ id: initMsg.id, result: { server: "fake-codex" } })}\n`);
  await startPromise;
  await waitFor(() => sent.some(msg => msg.method === "initialized"));
  sent.length = 0;

  return { bridge, child, sent };
}

test("CodexBridge immediately rejects unsupported server requests with JSON-RPC -32601 and never leaves them pending", async () => {
  const { bridge, child, sent } = await startFakeBridge();
  const rejectedEvents = [];
  const serverRequests = [];
  bridge.on("server-request-rejected", event => rejectedEvents.push(event));
  bridge.on("server-request", event => serverRequests.push(event));

  const unsupportedMethods = [
    "item/permissions/requestApproval",
    "execCommandApproval",
    "applyPatchApproval",
    "item/tool/requestUserInput",
    "custom/unknown/request"
  ];

  try {
    for (let i = 0; i < unsupportedMethods.length; i += 1) {
      const id = 100 + i;
      const method = unsupportedMethods[i];
      child.stdout.write(`${JSON.stringify({ id, method, params: { threadId: "t-1" } })}\n`);
    }

    await waitFor(() => sent.length === unsupportedMethods.length);

    assert.equal(bridge.serverRequests.size, 0);
    assert.equal(bridge.isBusy(), false);
    assert.equal(rejectedEvents.length, unsupportedMethods.length);
    assert.equal(serverRequests.length, unsupportedMethods.length);

    for (let i = 0; i < unsupportedMethods.length; i += 1) {
      const id = 100 + i;
      const method = unsupportedMethods[i];
      assert.deepEqual(sent[i], {
        id,
        error: {
          code: -32601,
          message: `Unsupported server request: ${method}`
        }
      });
      assert.equal(rejectedEvents[i].id, id);
      assert.equal(rejectedEvents[i].method, method);
      assert.equal(rejectedEvents[i].reason, "unsupported");
      assert.equal(rejectedEvents[i].responded, true);
      assert.equal(serverRequests[i].unsupported, true);
      assert.equal(serverRequests[i].rejected, true);
      assert.throws(() => bridge.respondApproval(id, "accept"), /no longer pending/);
    }
  } finally {
    bridge.close();
  }
});

test("CodexBridge respondApproval rejects and clears a manually injected unsupported server request", async () => {
  const { bridge, sent } = await startFakeBridge();

  try {
    bridge.serverRequests.set("555", {
      id: 555,
      method: "item/permissions/requestApproval",
      params: { threadId: "t-1" }
    });

    assert.throws(
      () => bridge.respondApproval(555, "decline"),
      /Unsupported server request: item\/permissions\/requestApproval/
    );
    assert.equal(bridge.serverRequests.size, 0);
    assert.deepEqual(sent, [
      {
        id: 555,
        error: {
          code: -32601,
          message: "Unsupported server request: item/permissions/requestApproval"
        }
      }
    ]);
  } finally {
    bridge.close();
  }
});

test("CodexBridge auto-declines unanswered supported approval requests on timeout", async () => {
  const { bridge, child, sent } = await startFakeBridge({ approvalTimeoutMs: 40 });
  const timeouts = [];
  bridge.on("server-request-timeout", event => timeouts.push(event));

  try {
    child.stdout.write(
      `${JSON.stringify({
        id: 77,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "t-timeout", command: "rm -rf /tmp/demo" }
      })}\n`
    );

    await waitFor(() => bridge.serverRequests.has("77"));
    assert.equal(bridge.isBusy(), true);

    await waitFor(() => timeouts.length === 1);

    assert.equal(bridge.serverRequests.size, 0);
    assert.equal(bridge.isBusy(), false);
    assert.deepEqual(sent, [{ id: 77, result: { decision: "decline" } }]);
    assert.equal(timeouts[0].id, 77);
    assert.equal(timeouts[0].method, "item/commandExecution/requestApproval");
    assert.equal(timeouts[0].decision, "decline");
    assert.equal(timeouts[0].responded, true);
    assert.throws(() => bridge.respondApproval(77, "accept"), /no longer pending/);
  } finally {
    bridge.close();
  }
});

test("CodexBridge clears pending approval and cancels timeout on serverRequest/resolved", async () => {
  const { bridge, child, sent } = await startFakeBridge({ approvalTimeoutMs: 50 });
  const timeouts = [];
  bridge.on("server-request-timeout", event => timeouts.push(event));

  try {
    child.stdout.write(
      `${JSON.stringify({
        id: 88,
        method: "item/fileChange/requestApproval",
        params: { threadId: "t-resolved" }
      })}\n`
    );
    await waitFor(() => bridge.serverRequests.has("88"));

    child.stdout.write(
      `${JSON.stringify({
        method: "serverRequest/resolved",
        params: { requestId: 88 }
      })}\n`
    );
    await waitFor(() => !bridge.serverRequests.has("88"));

    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(timeouts.length, 0);
    assert.deepEqual(sent, []);
  } finally {
    bridge.close();
  }
});

test("CodexBridge preserves normal supported approval flow and clears timeout after response", async () => {
  const { bridge, child, sent } = await startFakeBridge({ approvalTimeoutMs: 60 });
  const timeouts = [];
  const received = [];
  bridge.on("server-request-timeout", event => timeouts.push(event));
  bridge.on("server-request", event => received.push(event));

  try {
    child.stdout.write(
      `${JSON.stringify({
        id: 201,
        method: "item/commandExecution/requestApproval",
        params: { threadId: "t-ok", command: "npm test" }
      })}\n`
    );
    child.stdout.write(
      `${JSON.stringify({
        id: 202,
        method: "item/fileChange/requestApproval",
        params: { threadId: "t-ok" }
      })}\n`
    );

    await waitFor(() => bridge.serverRequests.has("201") && bridge.serverRequests.has("202"));
    assert.equal(received.length, 2);
    assert.equal(received[0].rejected, undefined);

    assert.throws(() => bridge.respondApproval(201, "invalid"), /Unsupported approval decision/);
    assert.equal(bridge.serverRequests.has("201"), true);

    await bridge.respondApproval(201, "accept");
    await bridge.respondApproval(202, "decline");

    assert.equal(bridge.serverRequests.size, 0);
    assert.equal(bridge.isBusy(), false);
    assert.deepEqual(sent, [
      { id: 201, result: { decision: "accept" } },
      { id: 202, result: { decision: "decline" } }
    ]);

    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(timeouts.length, 0);
    assert.equal(sent.length, 2);
  } finally {
    bridge.close();
  }
});

test("CodexBridge clears approval timeout timers when stopped before timeout", async () => {
  const { bridge, child, sent } = await startFakeBridge({ approvalTimeoutMs: 40 });
  const timeouts = [];
  bridge.on("server-request-timeout", event => timeouts.push(event));

  child.stdout.write(
    `${JSON.stringify({
      id: 301,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "t-stop" }
    })}\n`
  );
  await waitFor(() => bridge.serverRequests.has("301"));

  bridge.close();
  await new Promise(resolve => setTimeout(resolve, 80));

  assert.equal(bridge.serverRequests.size, 0);
  assert.equal(timeouts.length, 0);
  assert.deepEqual(sent, []);
});
