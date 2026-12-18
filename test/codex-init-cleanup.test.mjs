import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { CodexBridge } from "../server/codex-bridge.mjs";

const readyCli = async () => ({ resolvedPath: "codex" });

function createMockChild({ onInitialize, exitDelayMs = 0, ignoreSigterm = false } = {}) {
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  const signals = [];
  const received = [];

  let buf = "";
  child.stdin.on("data", chunk => {
    buf += chunk.toString("utf8");
    const parts = buf.split("\n");
    buf = parts.pop() ?? "";
    for (const line of parts) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      received.push(msg);
      if (msg.method === "initialize") {
        onInitialize?.(msg, child);
      } else if (msg.id !== undefined) {
        child.stdout.write(`${JSON.stringify({ id: msg.id, result: { ok: true, method: msg.method } })}\n`);
      }
    }
  });

  child.kill = signal => {
    signals.push(signal);
    child.killed = true;
    if (signal === "SIGTERM" && ignoreSigterm) return true;
    const finishExit = () => {
      if (child.signalCode !== null || child.exitCode !== null) return;
      child.signalCode = signal || "SIGTERM";
      child.emit("exit", null, child.signalCode);
      child.emit("close", null, child.signalCode);
    };
    if (exitDelayMs > 0) {
      setTimeout(finishExit, exitDelayMs);
    } else {
      queueMicrotask(finishExit);
    }
    return true;
  };

  return { child, signals, received };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    throw error;
  }
}

test("CodexBridge reaps child, listeners, and pending state when initialize returns an RPC error, then recovers on restart", async () => {
  let spawnCount = 0;
  let firstChild;
  let firstSignals;
  let listenerCountAtInitialize;
  let exitedBeforeStartRejected = false;

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    killGraceMs: 100,
    spawnImpl: () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        const mock = createMockChild({
          exitDelayMs: 25,
          onInitialize: (msg, child) => {
            listenerCountAtInitialize = child.stdout.listenerCount("data");
            child.stdout.write(`${JSON.stringify({ id: 999, method: "item/commandExecution/requestApproval", params: {} })}\n`);
            child.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32000, message: "init failed" } })}\n`);
          }
        });
        firstChild = mock.child;
        firstSignals = mock.signals;
        mock.child.once("exit", () => {
          exitedBeforeStartRejected = true;
        });
        return mock.child;
      }
      const mock = createMockChild({
        onInitialize: (msg, child) => {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { server: "codex-ok" } })}\n`);
        }
      });
      return mock.child;
    }
  });

  await assert.rejects(bridge.start(), /init failed/);

  assert.equal(exitedBeforeStartRejected, true, "start() must wait for failed child exit before rejecting");
  assert.deepEqual(firstSignals, ["SIGTERM"]);
  assert.equal(bridge.child, null);
  assert.equal(bridge.stdoutReader, null);
  assert.equal(bridge.ready, false);
  assert.equal(bridge.starting, null);
  assert.equal(bridge.pending.size, 0);
  assert.equal(bridge.serverRequests.size, 0);
  assert.equal(firstChild.listenerCount("exit"), 0);
  assert.equal(firstChild.listenerCount("error"), 0);
  assert.equal(listenerCountAtInitialize, 1, "bounded reader was attached during initialize");
  for (const event of ["data", "end", "error"]) {
    assert.equal(firstChild.stdout.listenerCount(event), 0, `bounded reader detached its ${event} listener`);
  }

  const info = await bridge.start();
  assert.deepEqual(info, { server: "codex-ok" });
  assert.equal(spawnCount, 2);
  assert.equal(bridge.ready, true);
  bridge.close();
});

test("CodexBridge terminates and reaps a real OS child process on initialize timeout (SIGTERM -> SIGKILL)", async t => {
  // Use only a local dummy Node process. Wait for its signal handler before
  // starting the short RPC timeout, so contended runners test escalation.
  const spawnedChild = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); process.send('ready'); process.disconnect();"],
    { stdio: ["pipe", "pipe", "pipe", "ipc"] }
  );
  t.after(() => {
    if (spawnedChild.exitCode === null && spawnedChild.signalCode === null) spawnedChild.kill("SIGKILL");
  });
  const [ready] = await once(spawnedChild, "message", { signal: AbortSignal.timeout(5000) });
  assert.equal(ready, "ready");
  const bridge = new CodexBridge({
    prepareCli: async () => ({ resolvedPath: process.execPath }),
    initTimeoutMs: 60,
    killGraceMs: 100,
    spawnImpl: () => spawnedChild
  });

  await assert.rejects(bridge.start(), /Codex RPC timeout: initialize/);

  assert.ok(spawnedChild?.pid, "child process should have been spawned");
  assert.equal(spawnedChild.signalCode, "SIGKILL", "hanging child ignoring SIGTERM must be escalated to SIGKILL");
  assert.equal(isPidAlive(spawnedChild.pid), false, "reaped child PID must no longer exist");
  assert.equal(bridge.child, null);
  assert.equal(bridge.stdoutReader, null);
  assert.equal(bridge.ready, false);
  assert.equal(bridge.starting, null);
  assert.equal(bridge.pending.size, 0);
  assert.equal(bridge.runtimeState().state, "stopped");
  assert.equal(spawnedChild.listenerCount("exit"), 0);
  assert.equal(spawnedChild.listenerCount("error"), 0);
});

test("CodexBridge terminates and reaps a real OS child process via SIGTERM on initialize timeout", async () => {
  let spawnedChild = null;
  const bridge = new CodexBridge({
    prepareCli: async () => ({ resolvedPath: process.execPath }),
    initTimeoutMs: 60,
    killGraceMs: 300,
    spawnImpl: () => {
      spawnedChild = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000);"],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
      return spawnedChild;
    }
  });

  await assert.rejects(bridge.start(), /Codex RPC timeout: initialize/);

  assert.ok(spawnedChild?.pid, "child process should have been spawned");
  assert.equal(spawnedChild.signalCode, "SIGTERM");
  assert.equal(isPidAlive(spawnedChild.pid), false, "terminated child PID must no longer exist");
  assert.equal(bridge.child, null);
  assert.equal(bridge.ready, false);
  assert.equal(bridge.starting, null);
});

test("CodexBridge prevents concurrent restart race while a failed initialization child is still exiting", async () => {
  let spawnCount = 0;
  let firstChildExited = false;
  let secondStartCalledBeforeExit = false;

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    killGraceMs: 200,
    spawnImpl: () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        const mock = createMockChild({
          exitDelayMs: 60,
          onInitialize: (msg, child) => {
            child.stdout.write(`${JSON.stringify({ id: msg.id, error: { code: -32000, message: "boom" } })}\n`);
          }
        });
        mock.child.once("exit", () => {
          firstChildExited = true;
        });
        return mock.child;
      }
      assert.equal(firstChildExited, true, "second child must not spawn before first child exits");
      return createMockChild({
        onInitialize: (msg, child) => {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { server: "recovered" } })}\n`);
        }
      }).child;
    }
  });

  const firstAttempt = bridge.start();
  await new Promise(resolve => setTimeout(resolve, 15));
  secondStartCalledBeforeExit = !firstChildExited;
  const concurrentAttempt = bridge.start();

  const [r1, r2] = await Promise.allSettled([firstAttempt, concurrentAttempt]);
  assert.equal(secondStartCalledBeforeExit, true);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.equal(spawnCount, 1, "concurrent start() during teardown must not spawn a competing child");
  assert.equal(firstChildExited, true);

  const info = await bridge.start();
  assert.deepEqual(info, { server: "recovered" });
  assert.equal(spawnCount, 2);
  bridge.close();
});

test("CodexBridge cleans up child reference and listeners on spawn error without calling kill", async () => {
  let killCalls = 0;
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    killCalls += 1;
    return true;
  };

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => {
      queueMicrotask(() => {
        child.emit("error", Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }));
      });
      return child;
    }
  });

  const error = await bridge.start().catch(caught => caught);
  assert.equal(error.code, "not_installed");
  assert.equal(killCalls, 0);
  assert.equal(bridge.child, null);
  assert.equal(bridge.stdoutReader, null);
  assert.equal(bridge.pending.size, 0);
  assert.equal(child.listenerCount("exit"), 0);
  assert.equal(child.listenerCount("error"), 0);
});

test("CodexBridge normal initialization, RPC, and clean shutdown continue to work", async () => {
  let mock;
  const bridge = new CodexBridge({
    prepareCli: readyCli,
    spawnImpl: () => {
      mock = createMockChild({
        onInitialize: (msg, child) => {
          child.stdout.write(`${JSON.stringify({ id: msg.id, result: { version: "1.0.0" } })}\n`);
        }
      });
      return mock.child;
    }
  });

  const info = await bridge.start();
  assert.deepEqual(info, { version: "1.0.0" });
  assert.equal(bridge.ready, true);
  assert.equal(bridge.runtimeState().state, "running");

  const list = await bridge.request("thread/list", {});
  assert.deepEqual(list, { ok: true, method: "thread/list" });
  assert.equal(mock.received.some(m => m.method === "initialized"), true);

  bridge.close();
  assert.equal(bridge.child, null);
  assert.equal(bridge.ready, false);
});

test("CodexBridge stop() during initialize waits for child exit without duplicate SIGTERM", async () => {
  let mock;
  let exitedBeforeStartSettled = false;

  const bridge = new CodexBridge({
    prepareCli: readyCli,
    killGraceMs: 200,
    spawnImpl: () => {
      mock = createMockChild({ exitDelayMs: 40 });
      mock.child.once("exit", () => {
        exitedBeforeStartSettled = true;
      });
      return mock.child;
    }
  });

  const startPromise = bridge.start();
  await new Promise(resolve => setTimeout(resolve, 10));
  bridge.stop({ reason: "shutdown" });

  await assert.rejects(startPromise, /codex app-server stopped \(shutdown\)/);
  assert.equal(exitedBeforeStartSettled, true);
  assert.deepEqual(mock.signals, ["SIGTERM"]);
  assert.equal(bridge.child, null);
  assert.equal(bridge.starting, null);
});
