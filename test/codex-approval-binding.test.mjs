import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { CodexBridge } from "../server/codex-bridge.mjs";

function createFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit("exit", 0, null));
    return true;
  };
  return child;
}

function readWrittenMessages(child) {
  const messages = [];
  let buffer = "";
  child.stdin.on("data", chunk => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim()) messages.push(JSON.parse(line));
    }
  });
  return messages;
}

async function startBridge({ now = () => Date.now(), approvalTimeoutMs = 1_000 } = {}) {
  const child = createFakeChild();
  const written = readWrittenMessages(child);
  const bridge = new CodexBridge({
    bin: "codex",
    cwd: process.cwd(),
    prepareCli: async () => ({ resolvedPath: "codex" }),
    spawnImpl: () => child,
    approvalTimeoutMs,
    now
  });
  const startPromise = bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  const initMsg = written.find(m => m.method === "initialize");
  child.stdout.write(`${JSON.stringify({ id: initMsg.id, result: { serverInfo: { name: "fake" } } })}\n`);
  await startPromise;
  return { bridge, child, written };
}

test("CodexBridge binds approval metadata and rejects wrong principal, thread, or turn", async () => {
  let currentTime = 10_000;
  const { bridge, child, written } = await startBridge({
    now: () => currentTime,
    approvalTimeoutMs: 5_000
  });
  try {
    let emitted = null;
    bridge.once("server-request", record => {
      emitted = record;
    });

    child.stdout.write(`${JSON.stringify({
      id: "req-bind-1",
      method: "item/commandExecution/requestApproval",
      params: {
        principal: "alice",
        threadId: "thread-1",
        turnId: "turn-1",
        command: "echo hi"
      }
    })}\n`);
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(emitted);
    assert.equal(emitted.principal, "alice");
    assert.equal(emitted.threadId, "thread-1");
    assert.equal(emitted.turnId, "turn-1");
    assert.equal(emitted.createdAt, 10_000);
    assert.equal(emitted.expiresAt, 15_000);

    // Wrong principal
    assert.throws(
      () => bridge.respondApproval("req-bind-1", "accept", { principal: "bob", threadId: "thread-1", turnId: "turn-1" }),
      err => err.code === "APPROVAL_PRINCIPAL_MISMATCH"
    );

    // Missing principal when request specifies one
    assert.throws(
      () => bridge.respondApproval("req-bind-1", "accept"),
      err => err.code === "APPROVAL_PRINCIPAL_MISMATCH"
    );

    // Wrong threadId
    assert.throws(
      () => bridge.respondApproval("req-bind-1", "accept", { principal: "alice", threadId: "thread-other", turnId: "turn-1" }),
      err => err.code === "APPROVAL_THREAD_MISMATCH"
    );

    // Wrong turnId
    assert.throws(
      () => bridge.respondApproval("req-bind-1", "accept", { principal: "alice", threadId: "thread-1", turnId: "turn-other" }),
      err => err.code === "APPROVAL_TURN_MISMATCH"
    );

    // Request is still pending for the legitimate approver
    await bridge.respondApproval("req-bind-1", "accept", {
      principal: "alice",
      threadId: "thread-1",
      turnId: "turn-1"
    });
    assert.ok(written.some(m => m.id === "req-bind-1" && m.result?.decision === "accept"));

    // Replay / reuse rejected
    assert.throws(
      () => bridge.respondApproval("req-bind-1", "accept", {
        principal: "alice",
        threadId: "thread-1",
        turnId: "turn-1"
      }),
      /no longer pending/
    );
  } finally {
    await bridge.stop();
  }
});

test("CodexBridge rejects expired approval requests and clears them", async () => {
  let currentTime = 20_000;
  const { bridge, child } = await startBridge({
    now: () => currentTime,
    approvalTimeoutMs: 5_000
  });
  try {
    child.stdout.write(`${JSON.stringify({
      id: "req-exp-1",
      method: "item/fileChange/requestApproval",
      params: {
        principal: "alice",
        threadId: "thread-2",
        turnId: "turn-2"
      }
    })}\n`);
    await new Promise(resolve => setImmediate(resolve));

    currentTime = 25_000;
    assert.throws(
      () => bridge.respondApproval("req-exp-1", "accept", {
        principal: "alice",
        threadId: "thread-2",
        turnId: "turn-2"
      }),
      err => err.code === "APPROVAL_EXPIRED"
    );
    assert.equal(bridge.serverRequests.size, 0);
  } finally {
    await bridge.stop();
  }
});
