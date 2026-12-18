import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { CodexBridge, DEFAULT_MAX_FRAME_BYTES, codexChildEnv } from "../server/codex-bridge.mjs";

function fakeChild() {
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

function createSlowChild({ highWaterMark = 32, autoRespond = true } = {}) {
  const child = new EventEmitter();
  child.pid = 51515;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killSignals = [];
  child.kill = signal => {
    child.killSignals.push(signal || "SIGTERM");
    child.killed = true;
    child.exitCode = 0;
    child.signalCode = signal || "SIGTERM";
    queueMicrotask(() => child.emit("exit", 0, child.signalCode));
    return true;
  };

  const received = [];
  const pendingWrites = [];
  let writeCallCount = 0;
  let paused = false;

  const processChunk = (chunk, callback) => {
    const text = chunk.toString("utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      if (autoRespond && "id" in msg && msg.method) {
        const result = msg.method === "initialize"
          ? { serverInfo: { name: "mock-codex" } }
          : { ok: true, method: msg.method, echo: msg.params?.seq ?? null };
        child.stdout.write(`${JSON.stringify({ id: msg.id, result })}\n`);
      }
    }
    callback();
  };

  child.stdin = new Writable({
    highWaterMark,
    write(chunk, _encoding, callback) {
      writeCallCount += 1;
      if (paused) {
        pendingWrites.push(() => processChunk(chunk, callback));
        return;
      }
      processChunk(chunk, callback);
    }
  });

  return {
    child,
    received,
    get writeCallCount() {
      return writeCallCount;
    },
    pause() {
      paused = true;
    },
    flushNext() {
      const fn = pendingWrites.shift();
      if (fn) fn();
    },
    resume() {
      paused = false;
      while (pendingWrites.length > 0) {
        const fn = pendingWrites.shift();
        fn();
      }
    }
  };
}

const readyCli = async () => ({ resolvedPath: "codex" });

async function startWithFakeChild(options = {}) {
  const child = fakeChild();
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => child,
    ...options
  });
  const startPromise = bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  child.stdout.write(`${JSON.stringify({ id: 1, result: { version: "test" } })}\n`);
  await startPromise;
  return { bridge, child };
}

test("Codex bridge reports a missing CLI before spawn", async () => {
  let spawned = false;
  const bridge = new CodexBridge({
    prepareCli: async () => {
      const error = new Error("codex が見つからないよ。入れ方: npm install -g @openai/codex");
      error.code = "not_installed";
      throw error;
    },
    spawnImpl: () => {
      spawned = true;
      return fakeChild();
    }
  });
  await assert.rejects(bridge.start(), /見つからないよ/);
  assert.equal(spawned, false);
  const health = await bridge.health();
  assert.equal(health.online, false);
  assert.equal(health.code, "not_installed");
});

test("Codex bridge rejects an unanswered RPC on timeout", async () => {
  const bridge = new CodexBridge({ prepareCli: readyCli, spawnImpl: fakeChild });
  const child = fakeChild();
  bridge.child = child;
  await assert.rejects(bridge.request("thread/list", {}, { skipStart: true, timeoutMs: 5 }), /RPC timeout/);
});

test("Codex bridge rejects pending requests when the CLI exits non-zero", async () => {
  const child = fakeChild();
  const bridge = new CodexBridge({ prepareCli: readyCli, spawnImpl: () => {
    queueMicrotask(() => child.emit("exit", 7, null));
    return child;
  }});
  await assert.rejects(bridge.start(), /exited \(code=7/);
  assert.equal(bridge.ready, false);
});

test("Codex bridge normal path delivers sequential and concurrent writes in FIFO order and clears queue", async () => {
  const proc = createSlowChild({ highWaterMark: 16 * 1024 });
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child
  });

  await bridge.start();
  const [r1, r2, r3] = await Promise.all([
    bridge.request("thread/list", { seq: 1 }),
    bridge.request("thread/list", { seq: 2 }),
    bridge.request("thread/list", { seq: 3 })
  ]);
  await bridge.notify("client/ping", { seq: 4 });

  assert.deepEqual([r1.echo, r2.echo, r3.echo], [1, 2, 3]);
  const methods = proc.received.map(m => `${m.method}:${m.params?.seq ?? ""}`);
  assert.deepEqual(methods, [
    "initialize:",
    "initialized:",
    "thread/list:1",
    "thread/list:2",
    "thread/list:3",
    "client/ping:4"
  ]);
  const state = bridge.runtimeState();
  assert.equal(state.stdinQueueLength, 0);
  assert.equal(state.stdinQueueBytes, 0);
  assert.equal(state.stdinBackpressured, false);
  bridge.stop();
});

test("Codex bridge waits for drain under slow stdin consumer and flushes bounded queue in order", async () => {
  const proc = createSlowChild({ highWaterMark: 32 });
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child,
    maxStdinQueueMessages: 3,
    maxStdinQueueBytes: 4096,
    stdinDrainTimeoutMs: 5000
  });

  await bridge.start();
  // Wait for initialized notification write callback to finish before pausing.
  await new Promise(resolve => setImmediate(resolve));
  const writesBeforePause = proc.writeCallCount;
  proc.pause();

  const p1 = bridge.request("thread/list", { seq: 1, pad: "a".repeat(64) }, { skipStart: true, timeoutMs: 5000 });
  const p2 = bridge.request("thread/list", { seq: 2, pad: "b".repeat(64) }, { skipStart: true, timeoutMs: 5000 });
  const p3 = bridge.request("thread/list", { seq: 3, pad: "c".repeat(64) }, { skipStart: true, timeoutMs: 5000 });

  assert.equal(proc.writeCallCount, writesBeforePause + 1, "only one write should be pushed to stdin while backpressured");
  const mid = bridge.runtimeState();
  assert.equal(mid.stdinBackpressured, true);
  assert.equal(mid.stdinQueueLength, 3);
  assert.equal(bridge.isBusy(), true);

  await assert.rejects(
    bridge.request("thread/list", { seq: 4, pad: "d".repeat(64) }, { skipStart: true, timeoutMs: 5000 }),
    error => error.code === "CODEX_STDIN_BACKPRESSURE" && /queue is full/i.test(error.message)
  );
  assert.throws(
    () => bridge.notify("client/overflow", { seq: 5 }),
    error => error.code === "CODEX_STDIN_BACKPRESSURE"
  );

  proc.resume();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual([r1.echo, r2.echo, r3.echo], [1, 2, 3]);
  const seqs = proc.received.filter(m => m.method === "thread/list").map(m => m.params.seq);
  assert.deepEqual(seqs, [1, 2, 3]);

  const after = bridge.runtimeState();
  assert.equal(after.stdinQueueLength, 0);
  assert.equal(after.stdinQueueBytes, 0);
  assert.equal(after.stdinBackpressured, false);
  bridge.stop();
});

test("Codex bridge enforces byte limit and cancels timed-out queued writes", async () => {
  const proc = createSlowChild({ highWaterMark: 32 });
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child,
    maxStdinQueueMessages: 16,
    maxStdinQueueBytes: 340,
    stdinDrainTimeoutMs: 5000
  });

  await bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  proc.pause();

  const p1 = bridge.request("thread/list", { seq: 1, pad: "x".repeat(64) }, { skipStart: true, timeoutMs: 5000 });
  const p2 = bridge.request("thread/list", { seq: 2, pad: "y".repeat(64) }, { skipStart: true, timeoutMs: 30 });

  await assert.rejects(
    bridge.request("thread/list", { seq: 3, pad: "z".repeat(64) }, { skipStart: true, timeoutMs: 5000 }),
    error => error.code === "CODEX_STDIN_BACKPRESSURE" && /byte limit/i.test(error.message)
  );
  assert.throws(
    () => bridge.notify("client/too-large", { blob: "w".repeat(360) }),
    error => error.code === "CODEX_STDIN_BACKPRESSURE" && /exceeds queue byte limit/i.test(error.message)
  );
  assert.ok(bridge.runtimeState().stdinQueueBytes <= 340);

  await assert.rejects(p2, /Codex RPC timeout: thread\/list/);
  assert.equal(bridge.runtimeState().stdinQueueLength, 1, "timed-out queued write should be removed from queue");

  proc.resume();
  const r1 = await p1;
  assert.equal(r1.echo, 1);
  const seqs = proc.received.filter(m => m.method === "thread/list").map(m => m.params.seq);
  assert.deepEqual(seqs, [1], "timed-out queued write must not be flushed to stdin");
  bridge.stop();
});

test("Codex bridge handles stdin EPIPE and unexpected close without uncaught errors and cleans up", async () => {
  const proc = createSlowChild({ highWaterMark: 32 });
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child,
    maxStdinQueueMessages: 4,
    stdinDrainTimeoutMs: 5000
  });

  const offlineEvents = [];
  bridge.on("offline", ev => offlineEvents.push(ev));

  await bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  proc.pause();

  const p1 = bridge.request("thread/list", { seq: 1, pad: "a".repeat(64) }, { skipStart: true, timeoutMs: 5000 });
  const p2 = bridge.request("thread/list", { seq: 2, pad: "b".repeat(64) }, { skipStart: true, timeoutMs: 5000 });

  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  proc.child.stdin.emit("error", epipe);

  await assert.rejects(p1, error => error.code === "EPIPE");
  await assert.rejects(p2, error => error.code === "EPIPE");
  assert.equal(offlineEvents.length, 1);
  assert.equal(offlineEvents[0].code, "EPIPE");
  assert.equal(bridge.ready, false);
  assert.equal(bridge.runtimeState().stdinQueueLength, 0);
  assert.equal(bridge.runtimeState().stdinQueueBytes, 0);
  assert.ok(proc.child.killSignals.includes("SIGTERM"));

  // Late duplicate stream error after cleanup must not throw uncaught exception.
  assert.doesNotThrow(() => proc.child.stdin.emit("error", epipe));

  const proc2 = createSlowChild({ highWaterMark: 32 });
  const bridge2 = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc2.child,
    maxStdinQueueMessages: 4,
    stdinDrainTimeoutMs: 5000
  });
  const offline2 = [];
  bridge2.on("offline", ev => offline2.push(ev));
  await bridge2.start();
  await new Promise(resolve => setImmediate(resolve));
  proc2.pause();

  const q1 = bridge2.request("thread/list", { seq: 1, pad: "a".repeat(64) }, { skipStart: true, timeoutMs: 5000 });
  proc2.child.stdin.emit("close");
  await assert.rejects(q1, error => error.code === "CODEX_STDIN_CLOSED");
  assert.equal(offline2.length, 1);
  assert.equal(bridge2.runtimeState().stdinQueueLength, 0);
});

test("Codex bridge bounds resources on a real stalled child process and disconnects on drain timeout", async () => {
  const maxBytes = 64 * 1024;
  const maxMessages = 4;
  let spawnedChild = null;

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => {
      // Child responds to initialize, then stops reading stdin completely to fill the OS pipe.
      const script = [
        "const fs = require('node:fs');",
        "let buf = '';",
        "function onData(chunk) {",
        "  buf += chunk.toString('utf8');",
        "  const nl = buf.indexOf('\\n');",
        "  if (nl === -1) return;",
        "  const msg = JSON.parse(buf.slice(0, nl));",
        "  process.stdin.off('data', onData);",
        "  process.stdin.pause();",
        "  process.stdout.write(JSON.stringify({ id: msg.id, result: { serverInfo: { name: 'stalled-codex' } } }) + '\\n');",
        "}",
        "process.stdin.on('data', onData);",
        "setInterval(() => {}, 1000);"
      ].join("\n");
      spawnedChild = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
      return spawnedChild;
    },
    maxStdinQueueMessages: maxMessages,
    maxStdinQueueBytes: maxBytes,
    stdinDrainTimeoutMs: 250,
    killGraceMs: 200
  });

  const offlineEvents = [];
  bridge.on("offline", ev => offlineEvents.push(ev));

  await bridge.start();
  assert.ok(spawnedChild && spawnedChild.pid);

  const payload = "P".repeat(16 * 1024);
  let backpressureRejected = 0;
  let observedMaxQueueBytes = 0;
  let observedMaxWritableLength = 0;
  const acceptedWrites = [];

  for (let i = 0; i < 40; i += 1) {
    try {
      const p = bridge.notify("client/flood", { seq: i, payload });
      acceptedWrites.push(p);
    } catch (error) {
      assert.equal(error.code, "CODEX_STDIN_BACKPRESSURE");
      backpressureRejected += 1;
    }
    const state = bridge.runtimeState();
    observedMaxQueueBytes = Math.max(observedMaxQueueBytes, state.stdinQueueBytes);
    if (spawnedChild.stdin) {
      observedMaxWritableLength = Math.max(observedMaxWritableLength, spawnedChild.stdin.writableLength);
    }
    // Let OS pipe buffer saturate once the first few writes are pushed.
    if (i < 10) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }

  assert.ok(backpressureRejected > 0, "excess writes must be rejected once OS pipe + bounded queue saturate");
  assert.ok(observedMaxQueueBytes <= maxBytes, `queued bytes (${observedMaxQueueBytes}) must stay <= ${maxBytes}`);
  assert.ok(
    observedMaxWritableLength <= maxBytes * 2,
    `child.stdin.writableLength (${observedMaxWritableLength}) must stay bounded`
  );

  // Wait for drain timeout disconnect and child exit.
  const exitPromise = new Promise(resolve => {
    if (spawnedChild.exitCode !== null || spawnedChild.signalCode !== null) resolve();
    else spawnedChild.once("exit", () => resolve());
  });
  await Promise.allSettled(acceptedWrites);
  await exitPromise;

  assert.equal(offlineEvents.length, 1);
  assert.equal(offlineEvents[0].code, "CODEX_STDIN_DRAIN_TIMEOUT");
  assert.equal(bridge.ready, false);
  assert.equal(bridge.runtimeState().stdinQueueLength, 0);
  assert.equal(bridge.runtimeState().stdinQueueBytes, 0);
});

test("Codex bridge cleans up spawned child process if initialize fails due to stdin byte limit", async () => {
  const proc = createSlowChild({ highWaterMark: 16 * 1024 });
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child,
    maxStdinQueueBytes: 32
  });

  await assert.rejects(
    bridge.start(),
    error => error.code === "CODEX_STDIN_BACKPRESSURE" && /exceeds queue byte limit/i.test(error.message)
  );
  assert.equal(bridge.child, null);
  assert.equal(bridge.ready, false);
  assert.ok(proc.child.killSignals.includes("SIGTERM"), "spawned child must be terminated when initialize fails");
});

test("Codex bridge respondApproval awaits stdin flush and rejects if stdin disconnects before delivery", async () => {
  const proc = createSlowChild({ highWaterMark: 32 });
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child,
    maxStdinQueueMessages: 4,
    stdinDrainTimeoutMs: 5000
  });

  await bridge.start();
  await new Promise(resolve => setImmediate(resolve));

  proc.child.stdout.write(`${JSON.stringify({
    id: 99,
    method: "item/commandExecution/requestApproval",
    params: { command: "echo ok" }
  })}\n`);
  await new Promise(resolve => setImmediate(resolve));

  proc.pause();
  // Saturate stdin with a first message so the approval response is queued behind it.
  const first = bridge.notify("client/pad", { pad: "p".repeat(64) });
  const approvalPromise = bridge.respondApproval(99, "accept");

  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  proc.child.stdin.emit("error", epipe);

  await assert.rejects(first, error => error.code === "EPIPE");
  await assert.rejects(approvalPromise, error => error.code === "EPIPE");
});

test("Codex bridge reports busy while start is awaiting initialized notification flush", async () => {
  const proc = createSlowChild({ highWaterMark: 16 * 1024, autoRespond: false });
  let releaseInitialized = null;
  const origWrite = proc.child.stdin._write.bind(proc.child.stdin);
  proc.child.stdin._write = (chunk, encoding, callback) => {
    const line = chunk.toString("utf8").trim();
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      origWrite(chunk, encoding, callback);
      proc.child.stdout.write(`${JSON.stringify({ id: msg.id, result: { serverInfo: { name: "mock-codex" } } })}\n`);
      return;
    }
    if (msg.method === "initialized") {
      releaseInitialized = () => origWrite(chunk, encoding, callback);
      return;
    }
    origWrite(chunk, encoding, callback);
  };

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => proc.child
  });

  const startPromise = bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseInitialized, "initialized notification should be in-flight");
  assert.equal(bridge.isBusy(), true);
  assert.deepEqual(await bridge.sleepIfIdle(), { slept: false, reason: "busy" });

  releaseInitialized();
  await startPromise;
  assert.equal(bridge.isBusy(), false);
  bridge.stop();
});

test("Codex bridge normalizes invalid maxFrameBytes to DEFAULT_MAX_FRAME_BYTES", () => {
  assert.equal(new CodexBridge({ maxFrameBytes: 0 }).maxFrameBytes, DEFAULT_MAX_FRAME_BYTES);
  assert.equal(new CodexBridge({ maxFrameBytes: -10 }).maxFrameBytes, DEFAULT_MAX_FRAME_BYTES);
  assert.equal(new CodexBridge({ maxFrameBytes: "invalid" }).maxFrameBytes, DEFAULT_MAX_FRAME_BYTES);
  assert.equal(new CodexBridge({ maxFrameBytes: 512.9 }).maxFrameBytes, 512);
});

test("Codex bridge parses chunked UTF-8, CRLF, and exact maxFrameBytes frames", async () => {
  const exactPayload = JSON.stringify({ method: "item/agentMessage/delta", params: { text: "日本語テスト" } });
  const exactBytes = Buffer.byteLength(exactPayload, "utf8");
  const { bridge, child } = await startWithFakeChild({ maxFrameBytes: exactBytes });
  try {
    const notifications = [];
    bridge.on("notification", event => notifications.push(event));

    // Split a multibyte UTF-8 sequence across chunks and terminate with CRLF.
    const buf = Buffer.from(`${exactPayload}\r\n`, "utf8");
    const splitPoint = buf.indexOf(0xe6) + 1; // middle of a 3-byte UTF-8 character
    child.stdout.write(buf.subarray(0, splitPoint));
    child.stdout.write(buf.subarray(splitPoint));
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, "item/agentMessage/delta");
    assert.equal(notifications[0].params.text, "日本語テスト");
  } finally {
    bridge.close();
  }
});

test("Codex bridge drops oversized stdout frames and recovers on the next newline", async () => {
  const { bridge, child } = await startWithFakeChild({ maxFrameBytes: 128 });
  try {
    const frameErrors = [];
    const notifications = [];
    bridge.on("frame-error", event => frameErrors.push(event));
    bridge.on("notification", event => notifications.push(event));

    const oversized = JSON.stringify({ method: "item/output", params: { data: "x".repeat(512) } });
    child.stdout.write(`${oversized}\n`);
    child.stdout.write(`${JSON.stringify({ method: "turn/completed", params: { turnId: "t-1" } })}\n`);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(frameErrors.length, 1);
    assert.equal(frameErrors[0].code, "frame_too_large");
    assert.equal(frameErrors[0].maxBytes, 128);
    assert.match(bridge.lastError, /exceeded limit \(128 bytes\)/);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, "turn/completed");
    assert.equal(notifications[0].params.turnId, "t-1");
  } finally {
    bridge.close();
  }
});

test("Codex bridge detects chunked oversized frames before newline without unbounded buffering", async () => {
  const { bridge, child } = await startWithFakeChild({ maxFrameBytes: 64 });
  try {
    const frameErrors = [];
    const notifications = [];
    bridge.on("frame-error", event => frameErrors.push(event));
    bridge.on("notification", event => notifications.push(event));

    // Stream chunks without any newline until well past maxFrameBytes.
    child.stdout.write("a".repeat(40));
    child.stdout.write("b".repeat(40));
    child.stdout.write("c".repeat(100));
    await new Promise(resolve => setImmediate(resolve));

    // Overflow must be detected immediately before a newline arrives, once per oversized frame.
    assert.equal(frameErrors.length, 1);
    assert.equal(frameErrors[0].code, "frame_too_large");

    // Terminate the oversized line and verify subsequent valid RPC response works.
    const reqPromise = bridge.request("thread/list", {}, { skipStart: true, timeoutMs: 1000 });
    child.stdout.write("\n");
    child.stdout.write(`${JSON.stringify({ id: 2, result: { data: [] } })}\n`);
    const result = await reqPromise;
    assert.deepEqual(result, { data: [] });
    assert.equal(frameErrors.length, 1);
    assert.equal(notifications.length, 0);
  } finally {
    bridge.close();
  }
});

test("Codex bridge safely ignores malformed JSON, non-object JSON, and invalid RPC shapes", async () => {
  const { bridge, child } = await startWithFakeChild({ maxFrameBytes: 512 });
  try {
    const notifications = [];
    const serverRequests = [];
    bridge.on("notification", event => notifications.push(event));
    bridge.on("server-request", event => serverRequests.push(event));

    // Invalid JSON, truncated frame, invalid UTF-8 bytes, JSON primitives, arrays, invalid id/method/params.
    child.stdout.write("not-json\n");
    child.stdout.write("{\"unterminated\":\n");
    child.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
    child.stdout.write("123\n");
    child.stdout.write("\"plain-string\"\n");
    child.stdout.write("true\n");
    child.stdout.write("null\n");
    child.stdout.write("[1, 2, 3]\n");
    child.stdout.write("{\"id\":null,\"method\":\"item/commandExecution/requestApproval\"}\n");
    child.stdout.write("{\"id\":{},\"result\":{}}\n");
    child.stdout.write("{\"method\":\"\"}\n");
    child.stdout.write("{\"method\":\"turn/started\",\"params\":\"not-an-object\"}\n");
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(serverRequests.length, 0);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, "turn/started");
    assert.deepEqual(notifications[0].params, {});

    // Non-object error field on a valid RPC response rejects safely.
    const errReq = bridge.request("thread/read", { threadId: "th-1" }, { skipStart: true, timeoutMs: 1000 });
    child.stdout.write(`${JSON.stringify({ id: 2, error: "unexpected-string-error" })}\n`);
    await assert.rejects(errReq, /Codex RPC failed: thread\/read/);

    // Subsequent normal RPC still succeeds.
    const okReq = bridge.request("model/list", {}, { skipStart: true, timeoutMs: 1000 });
    child.stdout.write(`${JSON.stringify({ id: 3, result: { data: [{ id: "gpt-5" }] } })}\n`);
    const okResult = await okReq;
    assert.deepEqual(okResult, { data: [{ id: "gpt-5" }] });
  } finally {
    bridge.close();
  }
});

test("Codex bridge terminates the child process if initialize fails due to an oversized response", async () => {
  const children = [];
  const killSignals = [];
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    maxFrameBytes: 64,
    initTimeoutMs: 30,
    spawnImpl: () => {
      const child = fakeChild();
      child.kill = signal => {
        killSignals.push(signal);
        queueMicrotask(() => child.emit("exit", null, signal));
        return true;
      };
      children.push(child);
      return child;
    }
  });

  const firstStart = bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  children[0].stdout.write(`${JSON.stringify({ id: 1, result: { padding: "x".repeat(256) } })}\n`);
  await assert.rejects(firstStart, /RPC timeout: initialize/);

  assert.equal(bridge.child, null);
  assert.equal(bridge.ready, false);
  assert.deepEqual(killSignals, ["SIGTERM"]);

  // A retry spawns a fresh child and initializes cleanly.
  const secondStart = bridge.start();
  await new Promise(resolve => setImmediate(resolve));
  children[1].stdout.write(`${JSON.stringify({ id: 2, result: { version: "ok" } })}\n`);
  const info = await secondStart;
  assert.deepEqual(info, { version: "ok" });
  bridge.close();
});

test("Codex bridge accepts an exact maxFrameBytes frame when CRLF is split across chunks", async () => {
  const exactPayload = JSON.stringify({ method: "turn/completed", params: { turnId: "t-crlf" } });
  const exactBytes = Buffer.byteLength(exactPayload, "utf8");
  const { bridge, child } = await startWithFakeChild({ maxFrameBytes: exactBytes });
  try {
    const frameErrors = [];
    const notifications = [];
    bridge.on("frame-error", event => frameErrors.push(event));
    bridge.on("notification", event => notifications.push(event));

    // Deliver CR at the end of chunk 1 and LF at the start of chunk 2.
    child.stdout.write(`${exactPayload}\r`);
    child.stdout.write("\n");
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(frameErrors.length, 0);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].method, "turn/completed");
    assert.equal(notifications[0].params.turnId, "t-crlf");
  } finally {
    bridge.close();
  }
});

test("codexChildEnv allowlists operational and Codex/OpenAI auth vars and excludes unrelated secrets", () => {
  const allowedVars = {
    PATH: "/usr/local/bin:/usr/bin",
    HOME: "/home/devmoter",
    USER: "devmoter",
    LOGNAME: "devmoter",
    SHELL: "/bin/bash",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    NO_COLOR: "1",
    LANG: "C.UTF-8",
    LANGUAGE: "en_US:en",
    TZ: "UTC",
    TMPDIR: "/tmp/codex-tmp",
    TMP: "/tmp/codex-tmp",
    TEMP: "/tmp/codex-tmp",
    LC_ALL: "C.UTF-8",
    LC_CTYPE: "en_US.UTF-8",
    LC_MESSAGES: "en_US.UTF-8",
    HTTP_PROXY: "http://proxy.example.test:8080",
    HTTPS_PROXY: "http://secure-proxy.example.test:8443",
    NO_PROXY: "localhost,127.0.0.1",
    ALL_PROXY: "socks5://proxy.example.test:1080",
    http_proxy: "http://lower-proxy.example.test:8080",
    https_proxy: "http://lower-secure.example.test:8443",
    no_proxy: "127.0.0.1",
    all_proxy: "socks5://lower.example.test:1080",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/extra-ca.pem",
    SSL_CERT_FILE: "/etc/ssl/ca.pem",
    SSL_CERT_DIR: "/etc/ssl/certs",
    CODEX_CA_CERTIFICATE: "/etc/ssl/codex-ca.pem",
    XDG_CONFIG_HOME: "/home/devmoter/.config",
    XDG_DATA_HOME: "/home/devmoter/.local/share",
    XDG_STATE_HOME: "/home/devmoter/.local/state",
    XDG_CACHE_HOME: "/home/devmoter/.cache",
    XDG_RUNTIME_DIR: "/run/user/1000",
    XDG_CONFIG_DIRS: "/etc/xdg",
    XDG_DATA_DIRS: "/usr/local/share:/usr/share",
    CODEX_HOME: "/home/devmoter/.codex",
    CODEX_API_KEY: "codex-api-key-test",
    CODEX_OSS_BASE_URL: "http://127.0.0.1:11434/v1",
    CODEX_OSS_PORT: "11434",
    OPENAI_API_KEY: "sk-openai-test",
    OPENAI_BASE_URL: "https://api.openai.com/v1",
    OPENAI_ORG_ID: "org-test",
    OPENAI_ORGANIZATION: "org-test-alt",
    OPENAI_PROJECT: "proj-test",
    OPENAI_PROJECT_ID: "proj-test-id"
  };

  const blockedVars = {
    DEVMOTER_AUTH_USERNAME: "devmoter",
    DEVMOTER_AUTH_PASSWORD: "owner-password-secret",
    DEVMOTER_API_TOKEN: "devmoter-token-secret",
    DEVMOTER_BASE_API_KEY: "base-api-secret",
    DEVMOTER_OPENAI_COMPAT_API_KEY: "compat-secret",
    DEVMOTER_BROWSER_TOKEN: "browser-secret",
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: "opencode-server-password",
    ANTHROPIC_API_KEY: "sk-ant-test",
    GEMINI_API_KEY: "gemini-secret",
    OPENROUTER_API_KEY: "openrouter-secret",
    GITHUB_TOKEN: "ghp_testtoken",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    DATABASE_URL: "postgres://user:pass@localhost/db",
    OAUTH_CLIENT_SECRET: "oauth-secret",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    NODE_OPTIONS: "--require=/tmp/evil.js",
    NODE_PATH: "/tmp/evil-node",
    LD_PRELOAD: "/tmp/evil.so",
    LD_LIBRARY_PATH: "/tmp/evil-lib",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
    DYLD_LIBRARY_PATH: "/tmp/evil-dylib",
    BASH_ENV: "/tmp/evil.sh",
    ENV: "/tmp/evil.sh",
    PYTHONPATH: "/tmp/evil-py",
    PYTHONSTARTUP: "/tmp/evil-py.py",
    RUBYOPT: "-r/tmp/evil.rb",
    PERL5OPT: "-M/tmp/evil.pm",
    LC_SECRET: "not-a-posix-locale",
    XDG_SECRET_TOKEN: "not-an-xdg-dir",
    CODEX_UNRELATED_SECRET: "must-not-inherit",
    ARBITRARY_SENTINEL_SECRET: "sentinel-value"
  };

  const result = codexChildEnv({ ...allowedVars, ...blockedVars });
  assert.deepEqual(result, allowedVars);
  for (const key of Object.keys(blockedVars)) {
    assert.equal(Object.hasOwn(result, key), false, `${key} must not be inherited`);
  }

  assert.deepEqual(codexChildEnv(null), {});
  assert.deepEqual(
    codexChildEnv({ PATH: 123, HOME: "/home/x", OPENAI_API_KEY: "bad\0value", ...JSON.parse('{"__proto__":"polluted"}') }),
    { HOME: "/home/x" }
  );
});

test("CodexBridge spawns codex app-server with allowlisted env and never inherits unrelated secrets", async () => {
  let capturedOptions = null;
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    baseEnv: {
      PATH: "/usr/bin",
      HOME: "/home/devmoter",
      CODEX_HOME: "/home/devmoter/.codex",
      OPENAI_API_KEY: "sk-openai-auth",
      DEVMOTER_AUTH_PASSWORD: "super-secret-password",
      OPENCODE_SERVER_PASSWORD: "opencode-secret",
      GITHUB_TOKEN: "ghp_secret",
      NODE_OPTIONS: "--require=/tmp/inject.js"
    },
    spawnImpl: (_bin, _args, options) => {
      capturedOptions = options;
      const child = fakeChild();
      child.stdin.on("data", chunk => {
        const lines = chunk.toString("utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          const msg = JSON.parse(line);
          if (msg.method === "initialize") {
            child.stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: "codex-test" } })}\n`);
          }
        }
      });
      return child;
    }
  });

  await bridge.start();
  bridge.close();

  assert.ok(capturedOptions && capturedOptions.env);
  assert.notEqual(capturedOptions.env, process.env);
  assert.deepEqual(capturedOptions.env, {
    PATH: "/usr/bin",
    HOME: "/home/devmoter",
    CODEX_HOME: "/home/devmoter/.codex",
    OPENAI_API_KEY: "sk-openai-auth"
  });
  assert.equal(Object.hasOwn(capturedOptions.env, "DEVMOTER_AUTH_PASSWORD"), false);
  assert.equal(Object.hasOwn(capturedOptions.env, "OPENCODE_SERVER_PASSWORD"), false);
  assert.equal(Object.hasOwn(capturedOptions.env, "GITHUB_TOKEN"), false);
  assert.equal(Object.hasOwn(capturedOptions.env, "NODE_OPTIONS"), false);
});

test("CodexBridge filters process.env by default when baseEnv is omitted", async () => {
  const sentinelKey = "DEVMOTER_TEST_UNRELATED_SECRET_C08";
  const previousSentinel = process.env[sentinelKey];
  const previousCodexHome = process.env.CODEX_HOME;
  process.env[sentinelKey] = "must-not-leak";
  process.env.CODEX_HOME = "/tmp/codex-home-default-env-test";

  let capturedOptions = null;
  try {
    const bridge = new CodexBridge({
      prepareCli: readyCli,
      spawnImpl: (_bin, _args, options) => {
        capturedOptions = options;
        const child = fakeChild();
        child.stdin.on("data", chunk => {
          const lines = chunk.toString("utf8").split("\n").filter(Boolean);
          for (const line of lines) {
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              child.stdout.write(`${JSON.stringify({ id: msg.id, result: { userAgent: "codex-test" } })}\n`);
            }
          }
        });
        return child;
      }
    });

    await bridge.start();
    bridge.close();
  } finally {
    if (previousSentinel === undefined) delete process.env[sentinelKey];
    else process.env[sentinelKey] = previousSentinel;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
  }

  assert.ok(capturedOptions && capturedOptions.env);
  assert.notEqual(capturedOptions.env, process.env);
  assert.equal(Object.hasOwn(capturedOptions.env, sentinelKey), false);
  assert.equal(capturedOptions.env.CODEX_HOME, "/tmp/codex-home-default-env-test");
});
