import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import { CodexBridge } from "../server/codex-bridge.mjs";
import { DevinBridge } from "../server/devin-bridge.mjs";
import { OpenCodeManager } from "../server/opencode-manager.mjs";
import {
  createCliMemoryModeController,
  parseIdleTimeoutMs,
  parseLowMemoryFlag,
  readEnvCliMemoryConfig,
  readProcessRssBytes
} from "../server/cli-memory-mode.mjs";

function fakeCodexProcess() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.killed = false;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("exit", 0, "SIGTERM"));
  };
  let buffer = "";
  child.stdin.on("data", chunk => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        child.stdout.write(`${JSON.stringify({ id: msg.id, result: { serverInfo: { name: "mock-codex" } } })}\n`);
      } else if (msg.id) {
        child.stdout.write(`${JSON.stringify({ id: msg.id, result: { ok: true, method: msg.method } })}\n`);
      }
    }
  });
  return child;
}

function fakeDevinProcess() {
  const child = new EventEmitter();
  child.pid = 535353;
  child.killed = false;
  child.exitCode = null;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    child.killed = true;
    child.exitCode = 0;
    queueMicrotask(() => child.emit("exit", 0, "SIGTERM"));
  };
  let buffer = "";
  child.stdin.on("data", chunk => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        child.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: "devin", version: "1.0.0" } }
        })}\n`);
      } else if (msg.method === "session/new") {
        child.stdout.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { sessionId: "sess_low_mem" }
        })}\n`);
      } else if (msg.id) {
        child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
      }
    }
  });
  return child;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

test("cli-memory-mode parses env flags, clamps idle timeout, persists updates, and reads RSS", async () => {
  assert.equal(parseLowMemoryFlag("1"), true);
  assert.equal(parseLowMemoryFlag("on-demand"), true);
  assert.equal(parseLowMemoryFlag("0"), false);
  assert.equal(parseLowMemoryFlag("always-on"), false);
  assert.equal(parseLowMemoryFlag(""), null);

  assert.equal(parseIdleTimeoutMs(1000), 10_000);
  assert.equal(parseIdleTimeoutMs(60_000), 60_000);

  const envConfig = readEnvCliMemoryConfig({
    DEVMOTER_CLI_LOW_MEMORY: "1",
    DEVMOTER_CLI_IDLE_TIMEOUT_MS: "120000"
  });
  assert.equal(envConfig.enabled, true);
  assert.equal(envConfig.idleTimeoutMs, 120_000);

  const rss = await readProcessRssBytes(process.pid);
  if (process.platform === "linux") {
    assert.ok(typeof rss === "number" && rss > 0, "expected Linux /proc VmRSS bytes");
  }

  const dir = await mkdtemp(join(tmpdir(), "devmoter-cli-mode-"));
  const filePath = join(dir, "cli-runtime-mode.json");
  try {
    const controller = createCliMemoryModeController({ filePath, env: {} });
    let lastCfg = null;
    controller.registerBackend("mock", {
      configureLowMemory(cfg) { lastCfg = cfg; },
      async sleepIfIdle() { return { slept: true, reason: "manual" }; },
      runtimeState() {
        return {
          name: "mock",
          state: lastCfg?.enabled ? "sleeping" : "running",
          running: !lastCfg?.enabled,
          sleeping: Boolean(lastCfg?.enabled),
          pid: null
        };
      }
    });

    const updated = await controller.update({ enabled: true, idleTimeoutMs: 90_000 });
    assert.equal(updated.enabled, true);
    assert.equal(updated.mode, "on-demand");
    assert.equal(updated.idleTimeoutMs, 90_000);
    assert.equal(updated.sleepingCount, 1);

    const reloaded = createCliMemoryModeController({ filePath, env: {} });
    await reloaded.load();
    assert.equal(reloaded.getConfig().enabled, true);
    assert.equal(reloaded.getConfig().idleTimeoutMs, 90_000);

    const slept = await controller.sleep();
    assert.deepEqual(slept.slept, ["mock"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cli-memory-mode keeps previous state and backend config unchanged when persist fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-cli-mode-fail-"));
  try {
    // Case 1: rename fails because target path is a directory (also verifies tmp file cleanup)
    const dirAsFilePath = join(dir, "cli-runtime-mode.json");
    await mkdir(dirAsFilePath);

    const controller = createCliMemoryModeController({
      filePath: dirAsFilePath,
      env: { DEVMOTER_CLI_LOW_MEMORY: "0", DEVMOTER_CLI_IDLE_TIMEOUT_MS: "120000" }
    });
    const applied = [];
    controller.registerBackend("mock", {
      configureLowMemory(cfg) { applied.push(cfg); },
      runtimeState() {
        const last = applied[applied.length - 1];
        return {
          name: "mock",
          state: last?.enabled ? "sleeping" : "running",
          running: !last?.enabled,
          sleeping: Boolean(last?.enabled),
          pid: null
        };
      }
    });

    assert.equal(applied.length, 1);
    assert.deepEqual(applied[0], { enabled: false, idleTimeoutMs: 120_000 });

    await assert.rejects(
      () => controller.update({ enabled: true, idleTimeoutMs: 60_000 }),
      error => Boolean(error && error.code)
    );

    assert.deepEqual(controller.getConfig(), {
      enabled: false,
      mode: "always-on",
      idleTimeoutMs: 120_000,
      source: "env"
    });
    assert.equal(controller.isEnabled(), false);
    assert.equal(applied.length, 1, "backend must not be reconfigured when persist fails");

    const status = await controller.status();
    assert.equal(status.enabled, false);
    assert.equal(status.idleTimeoutMs, 120_000);
    assert.equal(status.runningCount, 1);
    assert.equal(status.sleepingCount, 0);

    let lateCfg = null;
    controller.registerBackend("late", {
      configureLowMemory(cfg) { lateCfg = cfg; },
      runtimeState() { return { name: "late", state: "running", running: true, sleeping: false, pid: null }; }
    });
    assert.deepEqual(lateCfg, { enabled: false, idleTimeoutMs: 120_000 });

    const leftoverEntries = await readdir(dir);
    assert.deepEqual(leftoverEntries, ["cli-runtime-mode.json"], "failed persist must clean up temporary files");

    // Case 2: mkdir fails because a parent component is a regular file
    const blockerFile = join(dir, "blocker");
    await writeFile(blockerFile, "x", "utf8");
    const blockedController = createCliMemoryModeController({
      filePath: join(blockerFile, "cli-runtime-mode.json"),
      env: {}
    });
    await assert.rejects(
      () => blockedController.update({ enabled: true, idleTimeoutMs: 90_000 }),
      error => Boolean(error && error.code)
    );
    assert.equal(blockedController.isEnabled(), false);
    assert.equal(blockedController.getConfig().source, "default");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CodexBridge in low-memory mode stays sleeping on health, spawns on demand, and sleeps after idle", async () => {
  let spawnCount = 0;
  const bridge = new CodexBridge({
    bin: "codex",
    cwd: process.cwd(),
    onDemand: true,
    idleTimeoutMs: 40,
    prepareCli: async () => ({ ok: true, status: "ready" }),
    spawnImpl: () => {
      spawnCount += 1;
      return fakeCodexProcess();
    }
  });

  const passive = await bridge.health();
  assert.equal(passive.online, true);
  assert.equal(passive.sleeping, true);
  assert.equal(passive.state, "sleeping");
  assert.equal(spawnCount, 0, "health check must not spawn Codex in low-memory mode");

  const sleptEvents = [];
  bridge.on("sleeping", event => sleptEvents.push(event));

  const res1 = await bridge.request("thread/list", {});
  assert.equal(res1.ok, true);
  assert.equal(spawnCount, 1, "first RPC should spawn Codex on demand");

  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(sleptEvents.length, 1, "idle Codex process should sleep automatically");
  assert.equal(bridge.runtimeState().state, "sleeping");

  const res2 = await bridge.request("thread/list", {});
  assert.equal(res2.ok, true);
  assert.equal(spawnCount, 2, "next RPC after sleep should automatically re-spawn Codex");

  bridge.close();
});

test("DevinBridge in low-memory mode stays sleeping on health, spawns on demand, and sleeps when idle", async () => {
  let spawnCount = 0;
  const bridge = new DevinBridge({
    bin: "/fake/mock-devin-acp",
    cwd: process.cwd(),
    onDemand: true,
    idleTimeoutMs: 40,
    prepareCli: async () => ({ ok: true, status: "ready" }),
    runAuthStatus: async () => ({ ok: true, loggedIn: true, text: "Logged in" }),
    spawnImpl: () => {
      spawnCount += 1;
      return fakeDevinProcess();
    }
  });

  const passive = await bridge.health();
  assert.equal(passive.online, true);
  assert.equal(passive.sleeping, true);
  assert.equal(passive.loggedIn, true);
  assert.equal(spawnCount, 0, "health check must not spawn Devin ACP in low-memory mode");

  const session = await bridge.newSession({ cwd: process.cwd() });
  assert.equal(session.sessionId, "sess_low_mem");
  assert.equal(spawnCount, 1, "newSession should spawn Devin ACP on demand");

  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(bridge.runtimeState().state, "sleeping", "idle Devin ACP process should sleep automatically");

  bridge.close();
});

test("OpenCodeManager leaves the configured upstream to its supervisor in always-on mode", async (t) => {
  const manager = new OpenCodeManager({
    baseUrl: "http://127.0.0.1:49999",
    onDemand: false,
    prepareCli: async () => assert.fail("an ordinary request must not inspect a local CLI"),
    probeHealth: async () => assert.fail("the configured upstream need not provide health metadata"),
    spawnImpl: () => assert.fail("an ordinary request must not spawn a server")
  });
  t.after(() => manager.close());
  assert.deepEqual(await manager.ensureRunning(), { started: false, managed: false });
});

test("OpenCodeManager stays sleeping on passive health, spawns on demand, and stops on idle", async () => {
  let spawnCount = 0;
  let running = false;
  const manager = new OpenCodeManager({
    bin: "opencode",
    baseUrl: "http://127.0.0.1:49999",
    onDemand: true,
    idleTimeoutMs: 40,
    pollIntervalMs: 10,
    prepareCli: async () => ({ ok: true, status: "ready" }),
    probeHealth: async () => (running ? { online: true, status: 200, directory: "/tmp" } : { online: false, status: null, error: "offline" }),
    spawnImpl: () => {
      spawnCount += 1;
      const child = new EventEmitter();
      child.pid = 646464;
      child.killed = false;
      child.exitCode = null;
      child.kill = () => {
        child.killed = true;
        child.exitCode = 0;
        running = false;
        queueMicrotask(() => child.emit("exit", 0, "SIGTERM"));
      };
      setTimeout(() => { running = true; }, 15);
      return child;
    }
  });

  const passive = await manager.health();
  assert.equal(passive.online, true);
  assert.equal(passive.sleeping, true);
  assert.equal(spawnCount, 0, "passive health must not spawn OpenCode");

  await manager.ensureRunning();
  assert.equal(spawnCount, 1, "ensureRunning should start OpenCode on demand");
  assert.equal(manager.runtimeState().state, "running");

  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(manager.runtimeState().state, "sleeping", "idle managed OpenCode should sleep automatically");
  manager.close();
});

test("server exposes /api/system/cli-mode and /api/health low-memory metadata", async () => {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const stateDir = await mkdtemp(join(tmpdir(), "devmoter-low-mem-server-"));
  const auth = `Basic ${Buffer.from("devmoter:test-password-1234567890").toString("base64")}`;

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      DEVMOTER_AUTH_USERNAME: "devmoter",
      DEVMOTER_AUTH_PASSWORD: "test-password-1234567890",
      DEVMOTER_CLI_LOW_MEMORY: "1",
      DEVMOTER_CLI_IDLE_TIMEOUT_MS: "180000",
      HOME: stateDir,
      XDG_CONFIG_HOME: stateDir,
      OPENCODE_URL: "http://127.0.0.1:49379",
      CODEX_BIN: process.execPath
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/api/system/cli-mode`, { headers: { authorization: auth } });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry until listening
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, "server did not become ready");

    const modeRes = await fetch(`${baseUrl}/api/system/cli-mode`, { headers: { authorization: auth } });
    assert.equal(modeRes.status, 200);
    const mode = await modeRes.json();
    assert.equal(mode.enabled, true);
    assert.equal(mode.mode, "on-demand");
    assert.equal(mode.idleTimeoutMs, 180_000);
    assert.equal(Object.keys(mode.processes).length, 3);

    const untrustedSleepRes = await fetch(`${baseUrl}/api/system/cli-mode/sleep`, {
      method: "POST",
      headers: {
        authorization: auth,
        origin: baseUrl,
        "content-type": "application/json",
        "x-devmoter-operation-id": "op-cli-mode-untrusted-1"
      },
      body: JSON.stringify({ force: true })
    });
    assert.equal(untrustedSleepRes.status, 403);

    const bootstrapRes = await fetch(`${baseUrl}/api/devices/bootstrap`, {
      method: "POST",
      headers: {
        authorization: auth,
        origin: baseUrl,
        "content-type": "application/json"
      },
      body: JSON.stringify({ name: "cli-mode-test" })
    });
    assert.equal(bootstrapRes.status, 201);
    const deviceCookie = (bootstrapRes.headers.get("set-cookie") || "").split(";")[0];
    assert.match(deviceCookie, /^devmoter_device=/);

    const updateRes = await fetch(`${baseUrl}/api/system/cli-mode`, {
      method: "POST",
      headers: {
        authorization: auth,
        origin: baseUrl,
        cookie: deviceCookie,
        "content-type": "application/json",
        "x-devmoter-operation-id": "op-cli-mode-1"
      },
      body: JSON.stringify({ enabled: false, idleTimeoutMs: 600_000 })
    });
    assert.equal(updateRes.status, 200);
    const updated = await updateRes.json();
    assert.equal(updated.enabled, false);
    assert.equal(updated.mode, "always-on");
    assert.equal(updated.idleTimeoutMs, 600_000);

    const sleepRes = await fetch(`${baseUrl}/api/system/cli-mode/sleep`, {
      method: "POST",
      headers: {
        authorization: auth,
        origin: baseUrl,
        cookie: deviceCookie,
        "content-type": "application/json",
        "x-devmoter-operation-id": "op-cli-mode-sleep-1"
      },
      body: "{}"
    });
    assert.equal(sleepRes.status, 200);
    const sleepPayload = await sleepRes.json();
    assert.ok(Array.isArray(sleepPayload.slept));
    assert.equal(Object.keys(sleepPayload.status.processes).length, 3);
  } finally {
    child.kill("SIGTERM");
    await new Promise(resolve => child.once("exit", resolve));
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("OpenCodeManager awaits exit on sleep, escalates SIGTERM to SIGKILL, and re-wakes cleanly without misclassifying as external", async () => {
  let running = false;
  let spawnCount = 0;
  const signalsBySpawn = [];

  const manager = new OpenCodeManager({
    bin: "opencode",
    baseUrl: "http://127.0.0.1:49399",
    onDemand: true,
    idleTimeoutMs: 5_000,
    pollIntervalMs: 10,
    readyTimeoutMs: 2_000,
    killGraceMs: 100,
    prepareCli: async () => ({ resolvedPath: "/usr/bin/opencode", version: "1.19.6" }),
    probeHealth: async () => (running ? { online: true, status: 200, directory: "/tmp" } : { online: false, status: null }),
    spawnImpl: () => {
      spawnCount += 1;
      const idx = spawnCount;
      const signals = [];
      signalsBySpawn.push(signals);
      const child = new EventEmitter();
      child.pid = 70_000 + idx;
      child.killed = false;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = signal => {
        signals.push(signal);
        child.killed = true;
        // First spawned process ignores SIGTERM and only exits on SIGKILL.
        if (idx === 1 && signal === "SIGTERM") {
          return true;
        }
        child.signalCode = signal;
        running = false;
        queueMicrotask(() => child.emit("exit", null, signal));
        return true;
      };
      setTimeout(() => { running = true; }, 10);
      return child;
    }
  });

  await manager.ensureRunning();
  assert.equal(spawnCount, 1);
  assert.equal(manager.runtimeState().state, "running");

  // Sleep must wait for actual exit (via SIGKILL escalation after SIGTERM is ignored).
  const sleepResult = await manager.sleepIfIdle();
  assert.equal(sleepResult.slept, true);
  assert.deepEqual(signalsBySpawn[0], ["SIGTERM", "SIGKILL"]);
  assert.equal(running, false);
  assert.equal(manager.runtimeState().state, "sleeping");

  // Immediate re-wake must spawn a fresh managed process instead of latching onto the dying one as external.
  const wakeResult = await manager.ensureRunning();
  assert.equal(wakeResult.started, true);
  assert.equal(wakeResult.managed, true);
  assert.equal(spawnCount, 2);
  assert.equal(manager.runtimeState().state, "running");

  await manager.sleepIfIdle();
  manager.close();
});

test("CodexBridge escalates SIGTERM to SIGKILL when child ignores SIGTERM", async () => {
  const signals = [];
  const bridge = new CodexBridge({
    bin: "codex",
    cwd: "/tmp",
    onDemand: true,
    idleTimeoutMs: 5_000,
    killGraceMs: 100,
    prepareCli: async () => ({ resolvedPath: "/usr/bin/codex", version: "0.178.0" }),
    spawnImpl: () => {
      const child = fakeCodexProcess();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = signal => {
        signals.push(signal);
        child.killed = true;
        if (signal === "SIGTERM") return true;
        child.signalCode = signal;
        queueMicrotask(() => child.emit("exit", null, signal));
        return true;
      };
      return child;
    }
  });

  await bridge.request("model/list", {});
  const res = await bridge.sleepIfIdle();
  assert.equal(res.slept, true);
  await new Promise(resolve => setTimeout(resolve, 160));
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  bridge.close();
});
