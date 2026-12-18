import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  bindClientLifecycle,
  fetchWithConnectTimeout,
  parseTimeoutMs,
  readStreamWithIdleTimeout
} from "../server/sse-upstream.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function freePort() {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close(error => (error ? reject(error) : resolve())));
  return port;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function waitForReady(child, timeoutMs = 15000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DevMoter did not become ready: ${output}`)), timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes("DevMoter FAST:")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`DevMoter exited early with code ${code}: ${output}`));
    });
  });
}

async function waitForCondition(predicate, timeoutMs = 3000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

test("sse-upstream unit: readStreamWithIdleTimeout handles normal completion, disconnect cancel, and idle timeout release", async () => {
  assert.equal(parseTimeoutMs(undefined, 15000), 15000);
  assert.equal(parseTimeoutMs("250", 15000), 250);
  assert.equal(parseTimeoutMs("0", 15000), 0);
  assert.equal(parseTimeoutMs("-5", 15000), 15000);

  // 1. Normal completion releases reader lock without calling cancel.
  let normalCancelled = false;
  let doneCalled = false;
  const received = [];
  const normalStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: one\n\n"));
      controller.enqueue(new TextEncoder().encode("data: two\n\n"));
      controller.close();
    },
    cancel() {
      normalCancelled = true;
    }
  });
  const normalResult = await readStreamWithIdleTimeout(normalStream, {
    idleTimeoutMs: 500,
    onChunk: chunk => received.push(new TextDecoder().decode(chunk)),
    onDone: () => {
      doneCalled = true;
    }
  });
  assert.deepEqual(normalResult, { done: true, timedOut: false });
  assert.deepEqual(received, ["data: one\n\n", "data: two\n\n"]);
  assert.equal(doneCalled, true);
  assert.equal(normalCancelled, false);
  assert.equal(normalStream.locked, false);

  // 2. Client disconnect stops reading, cancels upstream stream, and releases reader lock.
  let disconnectCancelled = false;
  let stop = false;
  const disconnectStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: first\n\n"));
    },
    cancel() {
      disconnectCancelled = true;
    }
  });
  const disconnectResult = await readStreamWithIdleTimeout(disconnectStream, {
    idleTimeoutMs: 1000,
    shouldStop: () => stop,
    onChunk: () => {
      stop = true;
    }
  });
  assert.deepEqual(disconnectResult, { done: false, timedOut: false });
  assert.equal(disconnectCancelled, true);
  assert.equal(disconnectStream.locked, false);

  // 3. Idle timeout fires onTimeout, cancels upstream stream, and releases reader lock.
  let timeoutCancelled = false;
  let timeoutCallbackFired = false;
  const stalledStream = new ReadableStream({
    start() {},
    cancel() {
      timeoutCancelled = true;
    }
  });
  const timeoutResult = await readStreamWithIdleTimeout(stalledStream, {
    idleTimeoutMs: 60,
    onTimeout: () => {
      timeoutCallbackFired = true;
    },
    onChunk: () => {}
  });
  assert.deepEqual(timeoutResult, { done: false, timedOut: true });
  assert.equal(timeoutCallbackFired, true);
  assert.equal(timeoutCancelled, true);
  assert.equal(stalledStream.locked, false);
});

test("sse-upstream unit: fetchWithConnectTimeout aborts stalled connects and bindClientLifecycle unbinds cleanly", async () => {
  let signalAborted = false;
  await assert.rejects(
    () => fetchWithConnectTimeout(
      (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          signalAborted = true;
          reject(signal.reason || new Error("aborted"));
        }, { once: true });
      }),
      "http://127.0.0.1:1/event",
      {},
      { connectTimeoutMs: 50 }
    ),
    error => error?.name === "TimeoutError" && error?.code === "SSE_CONNECT_TIMEOUT"
  );
  assert.equal(signalAborted, true);

  const req = new EventEmitter();
  const res = new EventEmitter();
  res.writableEnded = false;
  let disconnects = 0;
  let timeouts = 0;
  const unbind = bindClientLifecycle(req, res, {
    onDisconnect: () => { disconnects += 1; },
    onTimeout: () => { timeouts += 1; },
    ignoreCloseWhenEnded: true
  });

  req.emit("timeout");
  res.emit("timeout");
  req.emit("aborted");
  res.emit("close");
  res.writableEnded = true;
  res.emit("close");
  assert.equal(timeouts, 2);
  assert.equal(disconnects, 2);

  unbind();
  req.emit("timeout");
  req.emit("aborted");
  res.emit("timeout");
  res.writableEnded = false;
  res.emit("close");
  assert.equal(timeouts, 2);
  assert.equal(disconnects, 2);
});

test("OpenCode SSE (/api/opencode/event and proxy SSE /api/opencode/session/:id) releases upstream connections on disconnect and timeout while preserving normal flow (#54)", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "devmoter-sse-release-")));
  const defaultDir = join(home, "default");
  const extraDir = join(home, "extra");
  await mkdir(defaultDir);
  await mkdir(extraDir);
  await mkdir(join(home, ".config", "opencode-pocket"), { recursive: true });
  await writeFile(join(home, ".config", "opencode-pocket", "projects.json"), JSON.stringify({
    version: 1,
    projects: [
      { id: "p-default", name: "default", path: defaultDir, addedAt: 1 },
      { id: "p-extra", name: "extra", path: extraDir, addedAt: 2 }
    ]
  }));

  const fixture = JSON.parse(await readFile(new URL("./fixtures/opencode/opencode-v1.19.5.json", import.meta.url), "utf8"));
  const authPassword = "sse-upstream-release-password-123";

  let eventMode = "normal";
  let globalEventMode = "normal";
  const openEventStreams = new Set();
  const closedEventDirectories = [];
  const openGlobalStreams = new Set();
  let closedGlobalCount = 0;

  const openCode = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://127.0.0.1").pathname;

    if (pathname === "/api/location") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ directory: defaultDir, project: { id: "p-default", worktree: defaultDir } }));
      return;
    }

    if (pathname === "/event") {
      const directory = String(req.headers["x-opencode-directory"] || "");
      if (eventMode === "hang-connect") {
        const entry = { req, res, directory };
        openEventStreams.add(entry);
        const markClosed = () => {
          if (openEventStreams.delete(entry)) closedEventDirectories.push(directory);
        };
        req.on("aborted", markClosed);
        res.on("close", markClosed);
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      const payload = {
        type: "session.updated",
        properties: { sessionID: "ses_ok", info: { id: "ses_ok", title: directory } }
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);

      if (eventMode === "normal") {
        res.end();
        return;
      }

      const entry = { req, res, directory };
      openEventStreams.add(entry);
      const markClosed = () => {
        if (openEventStreams.delete(entry)) closedEventDirectories.push(directory);
      };
      req.on("aborted", markClosed);
      res.on("close", markClosed);
      return;
    }

    if (pathname === "/api/session/sse_test") {
      if (globalEventMode === "hang-connect") {
        const entry = { req, res };
        openGlobalStreams.add(entry);
        const markClosed = () => {
          if (openGlobalStreams.delete(entry)) closedGlobalCount += 1;
        };
        req.on("aborted", markClosed);
        res.on("close", markClosed);
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write('data: {"type":"server.heartbeat","properties":{}}\n\n');

      if (globalEventMode === "normal") {
        res.end();
        return;
      }

      const entry = { req, res };
      openGlobalStreams.add(entry);
      const markClosed = () => {
        if (openGlobalStreams.delete(entry)) closedGlobalCount += 1;
      };
      req.on("aborted", markClosed);
      res.on("close", markClosed);
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(fixture[pathname] ?? { ok: true, path: pathname }));
  });

  const openCodePort = await listen(openCode);
  const port = await freePort();
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      OPENCODE_URL: `http://127.0.0.1:${openCodePort}`,
      OPENCODE_DIRECTORY: defaultDir,
      OPENCODE_SSE_CONNECT_TIMEOUT_MS: "200",
      OPENCODE_SSE_IDLE_TIMEOUT_MS: "350",
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: authPassword
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk.toString();
  });

  try {
    await waitForReady(child);
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {
      authorization: `Basic ${Buffer.from(`devmoter:${authPassword}`).toString("base64")}`,
      origin: baseUrl,
      accept: "text/event-stream"
    };

    // 1. Normal flow: /api/opencode/event and /api/opencode/global/event complete cleanly.
    const normalEvent = await fetch(`${baseUrl}/api/opencode/event`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(normalEvent.status, 200);
    const normalEventText = await normalEvent.text();
    assert.match(normalEventText, /session\.updated/);

    const normalGlobal = await fetch(`${baseUrl}/api/opencode/session/sse_test`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(normalGlobal.status, 200);
    const normalGlobalText = await normalGlobal.text();
    assert.match(normalGlobalText, /server\.heartbeat/);

    // 2. Client disconnect on /api/opencode/event releases both primary and extra project upstreams.
    eventMode = "hold";
    closedEventDirectories.length = 0;
    const eventAbort = new AbortController();
    const heldEvent = await fetch(`${baseUrl}/api/opencode/event`, {
      headers,
      signal: eventAbort.signal
    });
    assert.equal(heldEvent.status, 200);
    const eventReader = heldEvent.body.getReader();
    const firstEventChunk = await eventReader.read();
    assert.match(Buffer.from(firstEventChunk.value).toString("utf8"), /session\.updated/);
    assert.ok(await waitForCondition(() => openEventStreams.size === 2), "both primary and extra upstream streams should open");
    eventAbort.abort();
    await eventReader.cancel().catch(() => {});
    assert.ok(await waitForCondition(() => openEventStreams.size === 0), "all upstream /event streams should close on client disconnect");
    assert.deepEqual([...closedEventDirectories].sort(), [defaultDir, extraDir].sort());

    // 3. Client disconnect on proxy SSE (/api/opencode/session/sse_test) releases upstream.
    globalEventMode = "hold";
    closedGlobalCount = 0;
    const globalAbort = new AbortController();
    const heldGlobal = await fetch(`${baseUrl}/api/opencode/session/sse_test`, {
      headers,
      signal: globalAbort.signal
    });
    assert.equal(heldGlobal.status, 200);
    const globalReader = heldGlobal.body.getReader();
    const firstGlobalChunk = await globalReader.read();
    assert.match(Buffer.from(firstGlobalChunk.value).toString("utf8"), /server\.heartbeat/);
    assert.equal(openGlobalStreams.size, 1);
    globalAbort.abort();
    await globalReader.cancel().catch(() => {});
    assert.ok(await waitForCondition(() => openGlobalStreams.size === 0 && closedGlobalCount === 1), "proxy SSE upstream should close on client disconnect");

    // 4. Client timeout (AbortSignal.timeout) releases upstream on /api/opencode/event.
    closedEventDirectories.length = 0;
    const clientTimeoutRes = await fetch(`${baseUrl}/api/opencode/event`, {
      headers,
      signal: AbortSignal.timeout(120)
    });
    assert.equal(clientTimeoutRes.status, 200);
    await clientTimeoutRes.text().catch(() => {});
    assert.ok(await waitForCondition(() => openEventStreams.size === 0), "upstream streams should close when client times out");

    // 5. Upstream idle timeout closes upstream and finishes response on both /api/opencode/event and /api/opencode/global/event.
    closedEventDirectories.length = 0;
    const idleEventRes = await fetch(`${baseUrl}/api/opencode/event`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(idleEventRes.status, 200);
    const idleEventText = await idleEventRes.text();
    assert.match(idleEventText, /session\.updated/);
    assert.ok(await waitForCondition(() => openEventStreams.size === 0), "upstream /event streams should close after idle timeout");

    closedGlobalCount = 0;
    const idleGlobalRes = await fetch(`${baseUrl}/api/opencode/session/sse_test`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(idleGlobalRes.status, 200);
    const idleGlobalText = await idleGlobalRes.text();
    assert.match(idleGlobalText, /server\.heartbeat/);
    assert.ok(await waitForCondition(() => openGlobalStreams.size === 0 && closedGlobalCount === 1), "proxy SSE upstream should close after idle timeout");

    // 6. Upstream connect timeout aborts stalled upstream and returns 504 on both routes.
    eventMode = "hang-connect";
    closedEventDirectories.length = 0;
    const connectTimeoutEvent = await fetch(`${baseUrl}/api/opencode/event`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(connectTimeoutEvent.status, 504);
    assert.ok(await waitForCondition(() => openEventStreams.size === 0), "stalled /event upstream connect should be aborted on timeout");

    globalEventMode = "hang-connect";
    closedGlobalCount = 0;
    const connectTimeoutGlobal = await fetch(`${baseUrl}/api/opencode/session/sse_test`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(connectTimeoutGlobal.status, 504);
    assert.ok(await waitForCondition(() => openGlobalStreams.size === 0 && closedGlobalCount === 1), "stalled /global/event upstream connect should be aborted on timeout");

    // 7. Server remains healthy after disconnects and timeouts.
    const health = await fetch(`${baseUrl}/api/health`, {
      headers,
      signal: AbortSignal.timeout(4000)
    });
    assert.equal(health.status, 200);
    assert.equal(child.exitCode, null);
  } finally {
    for (const entry of openEventStreams) entry.res.destroy();
    for (const entry of openGlobalStreams) entry.res.destroy();
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), new Promise(resolve => setTimeout(resolve, 1500))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await new Promise(resolve => openCode.close(resolve));
    await rm(home, { recursive: true, force: true });
  }

  assert.doesNotMatch(stderr, /ERR_HTTP_HEADERS_SENT/);
  assert.doesNotMatch(stderr, /uncaughtException|Unhandled/);
});
