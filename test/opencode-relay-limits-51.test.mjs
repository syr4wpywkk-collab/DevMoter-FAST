import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PROXY_ROUTE_TABLE } from "../server/proxy-route-policy.mjs";
import {
  OPENCODE_PROXY_ROUTE_BODY_LIMITS,
  OPENCODE_RELAY_DEFAULTS,
  createConcurrencyLimiter,
  parsePositiveIntEnv,
  readBoundedBody,
  resolveOpenCodeRouteBodyLimit
} from "../server/relay-request-limits.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function freePort() {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => (error ? reject(error) : resolve())));
  return port;
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

async function waitForReady(child, timeoutMs = 30000) {
  let output = "";
  let stderr = "";
  child.stderr.on("data", chunk => {
    stderr += chunk.toString();
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DevMoter did not become ready: ${output}\n${stderr}`)), timeoutMs);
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
      reject(new Error(`DevMoter exited early with code ${code}: ${output}\n${stderr}`));
    });
  });
  return { getStderr: () => stderr };
}

function sendChunkedPost({ port, path, headers, chunks }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: {
        "transfer-encoding": "chunked",
        ...headers
      }
    }, res => {
      const bodyChunks = [];
      res.on("data", chunk => bodyChunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(bodyChunks).toString("utf8")
      }));
    });
    req.on("error", error => {
      // If the server closed the socket after sending 413, ignore write EPIPE/ECONNRESET
      // when a response is already handled; otherwise surface the error.
      if (req.res) return;
      reject(error);
    });
    for (const chunk of chunks) {
      if (req.destroyed) break;
      req.write(chunk);
    }
    if (!req.destroyed) req.end();
  });
}

function sendStalledPost({ port, path, headers, declaredLength = 128 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: {
        "content-length": String(declaredLength),
        ...headers
      }
    }, res => {
      const bodyChunks = [];
      res.on("data", chunk => bodyChunks.push(chunk));
      res.on("end", () => {
        req.destroy();
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(bodyChunks).toString("utf8")
        });
      });
    });
    req.on("error", error => {
      if (req.res) return;
      reject(error);
    });
    // Flush headers and stall without sending the declared body.
    req.flushHeaders();
  });
}

// ---------------------------------------------------------------------------
// Unit tests for server/relay-request-limits.mjs

test("every write route in PROXY_ROUTE_TABLE has an explicit per-route byte limit", () => {
  for (const entry of PROXY_ROUTE_TABLE) {
    if (entry.kind === "write") {
      const key = `${entry.method} ${entry.template}`;
      assert.equal(
        OPENCODE_PROXY_ROUTE_BODY_LIMITS.has(key),
        true,
        `missing explicit per-route byte limit for ${key}`
      );
      const limit = resolveOpenCodeRouteBodyLimit(entry.method, entry.template);
      assert.ok(limit > 0 && limit <= 256 * 1024, `${key} should have a bounded JSON limit, got ${limit}`);
    } else {
      assert.equal(resolveOpenCodeRouteBodyLimit(entry.method, entry.template), 0);
    }
  }
  assert.equal(resolveOpenCodeRouteBodyLimit("POST", "/api/unknown"), OPENCODE_RELAY_DEFAULTS.defaultBodyBytes);
});

test("readBoundedBody enforces Content-Length, actual streamed bytes (UTF-8), timeout, and abort", async () => {
  // 1. Exact byte boundary passes (multi-byte UTF-8: "あ" is 3 bytes).
  const okStream = new PassThrough();
  okStream.headers = {};
  const okPromise = readBoundedBody(okStream, { maxBytes: 6, timeoutMs: 2000 });
  okStream.write(Buffer.from("ああ", "utf8")); // 6 bytes, 2 chars
  okStream.end();
  const okBuf = await okPromise;
  assert.equal(okBuf.byteLength, 6);

  // 2. Multi-byte UTF-8 exceeding real byte limit (3 chars = 9 bytes > 6 bytes) fails with 413.
  const utf8Stream = new PassThrough();
  utf8Stream.headers = {};
  const utf8Promise = readBoundedBody(utf8Stream, { maxBytes: 6, timeoutMs: 2000 });
  utf8Stream.write(Buffer.from("あああ", "utf8"));
  await assert.rejects(utf8Promise, err => err.status === 413 && err.code === "BODY_TOO_LARGE" && err.closeConnection === true);

  // 3. Upfront Content-Length rejection without reading stream.
  const clStream = new PassThrough();
  clStream.headers = { "content-length": "100" };
  await assert.rejects(
    readBoundedBody(clStream, { maxBytes: 64, timeoutMs: 2000 }),
    err => err.status === 413 && err.code === "BODY_TOO_LARGE" && err.limitBytes === 64
  );

  // 4. Spoofed small Content-Length with larger actual body still rejects at real byte boundary.
  const spoofStream = new PassThrough();
  spoofStream.headers = { "content-length": "4" };
  const spoofPromise = readBoundedBody(spoofStream, { maxBytes: 10, timeoutMs: 2000 });
  spoofStream.write(Buffer.alloc(6, 0x61));
  spoofStream.write(Buffer.alloc(6, 0x62));
  await assert.rejects(spoofPromise, err => err.status === 413 && err.code === "BODY_TOO_LARGE");

  // 5. Stalled body triggers 408 BODY_TIMEOUT.
  const slowStream = new PassThrough();
  slowStream.headers = {};
  await assert.rejects(
    readBoundedBody(slowStream, { maxBytes: 1024, timeoutMs: 60 }),
    err => err.status === 408 && err.code === "BODY_TIMEOUT" && err.closeConnection === true
  );

  // 6. Premature close triggers 499 BODY_ABORTED.
  const abortStream = new PassThrough();
  abortStream.headers = {};
  const abortPromise = readBoundedBody(abortStream, { maxBytes: 1024, timeoutMs: 2000 });
  abortStream.destroy();
  await assert.rejects(abortPromise, err => err.status === 499 && err.code === "BODY_ABORTED");
});

test("createConcurrencyLimiter enforces maxConcurrent with idempotent release", () => {
  const limiter = createConcurrencyLimiter({ maxConcurrent: 2 });
  const r1 = limiter.tryAcquire();
  const r2 = limiter.tryAcquire();
  assert.ok(r1);
  assert.ok(r2);
  assert.equal(limiter.tryAcquire(), null);
  assert.deepEqual(limiter.getStats(), { active: 2, maxConcurrent: 2 });

  // Double release must not underflow or free extra slots.
  r1();
  r1();
  assert.deepEqual(limiter.getStats(), { active: 1, maxConcurrent: 2 });

  const r3 = limiter.tryAcquire();
  assert.ok(r3);
  assert.equal(limiter.tryAcquire(), null);
  r2();
  r3();
  assert.deepEqual(limiter.getStats(), { active: 0, maxConcurrent: 2 });

  assert.equal(parsePositiveIntEnv("5", 10, { min: 1, max: 100 }), 5);
  assert.equal(parsePositiveIntEnv("0", 10, { min: 1, max: 100 }), 10);
  assert.equal(parsePositiveIntEnv("abc", 10, { min: 1, max: 100 }), 10);
  assert.equal(parsePositiveIntEnv("500", 10, { min: 1, max: 100 }), 100);
});

// ---------------------------------------------------------------------------
// Integration tests against server.mjs

test("OpenCode relay enforces per-route byte limits, body/upstream timeouts, and concurrency limits (#51)", async t => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-relay-limits-51-"));
  const projectDir = join(home, "project");
  await mkdir(projectDir);
  const authPassword = "relay-limits-51-password-123";

  const upstreamHits = [];
  let holdResolvers = [];
  let hangAborted = false;

  const upstream = http.createServer(async (req, res) => {
    const path = req.url.split("?")[0];
    if (req.method === "GET" && path === "/global/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ healthy: true, version: "1.19.5" }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    upstreamHits.push({ method: req.method, path, bytes: rawBody.byteLength });

    if (req.method === "GET" && path === "/api/location") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ directory: projectDir }));
      return;
    }

    if (req.method === "POST" && path === "/api/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ses_limit_51", agent: "build", receivedBytes: rawBody.byteLength }));
      return;
    }

    if (req.method === "GET" && path === "/api/session/ses_limit_51") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { id: "ses_limit_51", agent: "build" } }));
      return;
    }

    if (req.method === "POST" && path === "/api/session/ses_limit_51/agent") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "GET" && path === "/api/session/ses_hang") {
      res.on("close", () => {
        if (!res.writableEnded) hangAborted = true;
      });
      // Intentionally never respond so upstream timeout fires.
      return;
    }

    if (req.method === "GET" && path === "/api/session/ses_midstream_hang") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("partial-body-");
      // Intentionally stall mid-body so upstream timeout fires after headers are sent.
      return;
    }

    if (req.method === "GET" && path === "/api/session/ses_hold_slot") {
      await new Promise(resolve => {
        holdResolvers.push(resolve);
      });
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ released: true }));
      }
      return;
    }

    if (req.method === "GET" && path === "/api/session/ses_long_sse") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write("data: first\n\n");
      // Emit second chunk after OPENCODE_PROXY_UPSTREAM_TIMEOUT_MS (350ms) to prove SSE is not killed.
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.end("data: after-timeout\n\n");
        }
      }, 450);
      return;
    }

    if (req.method === "GET" && path === "/event") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      res.write(`data: ${JSON.stringify({
        type: "message.part.delta",
        properties: { sessionID: "ses_limit_51", messageID: "msg_1", partID: "prt_1", field: "text", delta: "hi" }
      })}\n\n`);
      res.on("close", () => {
        if (!res.writableEnded && !res.destroyed) res.end();
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  const upstreamPort = await listen(upstream);
  const appPort = await freePort();

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(appPort),
      OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
      OPENCODE_DIRECTORY: projectDir,
      CODEX_CWD: projectDir,
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: authPassword,
      DEVMOTER_SANDBOX: "off",
      OPENCODE_PROXY_BODY_TIMEOUT_MS: "250",
      OPENCODE_PROXY_UPSTREAM_TIMEOUT_MS: "350",
      OPENCODE_PROXY_MAX_CONCURRENT: "2",
      OPENCODE_SSE_MAX_CONCURRENT: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  t.after(async () => {
    for (const resolve of holdResolvers) resolve();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await Promise.race([once(child, "exit"), new Promise(resolve => setTimeout(resolve, 1500))]);
      if (child.exitCode === null) child.kill("SIGKILL");
    }
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
    await rm(home, { recursive: true, force: true });
  });

  const { getStderr } = await waitForReady(child);
  const baseUrl = `http://127.0.0.1:${appPort}`;
  const authorization = `Basic ${Buffer.from(`devmoter:${authPassword}`).toString("base64")}`;
  const baseHeaders = { authorization, origin: baseUrl };
  let opSeq = 0;
  const postHeaders = () => ({
    ...baseHeaders,
    "content-type": "application/json",
    "x-pocket-operation-id": `op-51-${++opSeq}`
  });

  // 1. Normal POST /api/opencode/session within 64 KiB succeeds (including 20 KiB payload > 16 KiB agent limit).
  const createRes = await fetch(`${baseUrl}/api/opencode/session`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ agent: "build", title: "a".repeat(20 * 1024) }),
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.id, "ses_limit_51");

  // 2. Per-route limit: POST /api/opencode/session/ses_limit_51/agent limit is 16 KiB.
  const hitsBeforeAgentOversize = upstreamHits.length;
  const agentOversize = await fetch(`${baseUrl}/api/opencode/session/ses_limit_51/agent`, {
    method: "POST",
    headers: postHeaders(),
    body: JSON.stringify({ agent: "build", pad: "x".repeat(17 * 1024) }),
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(agentOversize.status, 413);
  assert.equal(agentOversize.headers.get("connection"), "close");
  const agentOversizeJson = await agentOversize.json();
  assert.equal(agentOversizeJson.code, "BODY_TOO_LARGE");
  assert.equal(agentOversizeJson.limitBytes, 16 * 1024);
  assert.equal(upstreamHits.length, hitsBeforeAgentOversize, "oversized agent request must not reach upstream");

  // 3. Per-route limit: POST /api/opencode/session limit is 64 KiB (chunked without Content-Length + multi-byte UTF-8).
  const hitsBeforeChunked = upstreamHits.length;
  // 25,000 Japanese characters = 75,000 UTF-8 bytes (> 65,536 bytes), sent chunked.
  const utf8Chunk = Buffer.from(JSON.stringify({ title: "あ".repeat(25_000) }), "utf8");
  assert.ok(utf8Chunk.byteLength > 64 * 1024);
  const chunkedRes = await sendChunkedPost({
    port: appPort,
    path: "/api/opencode/session",
    headers: postHeaders(),
    chunks: [utf8Chunk.subarray(0, 32 * 1024), utf8Chunk.subarray(32 * 1024)]
  });
  assert.equal(chunkedRes.status, 413);
  assert.equal(chunkedRes.headers.connection, "close");
  assert.equal(JSON.parse(chunkedRes.body).code, "BODY_TOO_LARGE");
  assert.equal(upstreamHits.length, hitsBeforeChunked, "chunked oversized request must not reach upstream");

  // 4. Body read timeout returns 408 BODY_TIMEOUT with Connection: close and never hits upstream.
  const hitsBeforeTimeout = upstreamHits.length;
  const stalledRes = await sendStalledPost({
    port: appPort,
    path: "/api/opencode/session",
    headers: postHeaders(),
    declaredLength: 128
  });
  assert.equal(stalledRes.status, 408);
  assert.equal(stalledRes.headers.connection, "close");
  assert.equal(JSON.parse(stalledRes.body).code, "BODY_TIMEOUT");
  assert.equal(upstreamHits.length, hitsBeforeTimeout, "timed-out request body must not reach upstream");

  // 5. Upstream timeout returns 504 UPSTREAM_TIMEOUT and aborts upstream.
  const hangRes = await fetch(`${baseUrl}/api/opencode/session/ses_hang`, {
    headers: baseHeaders,
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(hangRes.status, 504);
  assert.equal((await hangRes.json()).code, "UPSTREAM_TIMEOUT");
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(hangAborted, true, "timed-out upstream request must be aborted");

  // 5b. Mid-stream upstream timeout after 200 headers destroys the response instead of ending cleanly.
  const midHangRes = await fetch(`${baseUrl}/api/opencode/session/ses_midstream_hang`, {
    headers: baseHeaders,
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(midHangRes.status, 200);
  await assert.rejects(midHangRes.text(), "mid-stream timeout must abort the response stream rather than returning a truncated 200");

  // 6. Long-lived SSE response through proxy() is NOT killed by OPENCODE_PROXY_UPSTREAM_TIMEOUT_MS once headers arrive.
  const longSseRes = await fetch(`${baseUrl}/api/opencode/session/ses_long_sse`, {
    headers: { ...baseHeaders, accept: "text/event-stream" },
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(longSseRes.status, 200);
  const longSseText = await longSseRes.text();
  assert.match(longSseText, /data: first/);
  assert.match(longSseText, /data: after-timeout/);

  // 7. Concurrent relay request limit (OPENCODE_PROXY_MAX_CONCURRENT=2).
  holdResolvers = [];
  const p1 = fetch(`${baseUrl}/api/opencode/session/ses_hold_slot`, { headers: baseHeaders, signal: AbortSignal.timeout(4000) });
  const p2 = fetch(`${baseUrl}/api/opencode/session/ses_hold_slot`, { headers: baseHeaders, signal: AbortSignal.timeout(4000) });
  // Wait until both requests have arrived at upstream.
  const waitDeadline = Date.now() + 3000;
  while (holdResolvers.length < 2 && Date.now() < waitDeadline) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(holdResolvers.length, 2, "expected 2 concurrent relay requests at upstream");

  const hitsBeforeSaturation = upstreamHits.length;
  const thirdRes = await fetch(`${baseUrl}/api/opencode/location`, {
    headers: baseHeaders,
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(thirdRes.status, 429);
  assert.equal(thirdRes.headers.get("retry-after"), "1");
  assert.equal((await thirdRes.json()).code, "RELAY_CONCURRENCY_LIMIT");
  assert.equal(upstreamHits.length, hitsBeforeSaturation, "429-rejected request must not reach upstream");

  // Release held requests and confirm slots recover cleanly.
  for (const resolve of holdResolvers) resolve();
  holdResolvers = [];
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  const afterRecovery = await fetch(`${baseUrl}/api/opencode/location`, {
    headers: baseHeaders,
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(afterRecovery.status, 200);

  // 8. Concurrent SSE event stream limit (OPENCODE_SSE_MAX_CONCURRENT=1).
  const sseAbort = new AbortController();
  const sse1 = await fetch(`${baseUrl}/api/opencode/event`, {
    headers: { ...baseHeaders, accept: "text/event-stream" },
    signal: sseAbort.signal
  });
  assert.equal(sse1.status, 200);
  const sseReader = sse1.body.getReader();

  const sse2 = await fetch(`${baseUrl}/api/opencode/event`, {
    headers: { ...baseHeaders, accept: "text/event-stream" },
    signal: AbortSignal.timeout(4000)
  });
  assert.equal(sse2.status, 429);
  assert.equal(sse2.headers.get("retry-after"), "1");
  assert.equal((await sse2.json()).code, "RELAY_CONCURRENCY_LIMIT");

  sseAbort.abort();
  await sseReader.cancel().catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 150));

  const sse3Abort = new AbortController();
  const sse3 = await fetch(`${baseUrl}/api/opencode/event`, {
    headers: { ...baseHeaders, accept: "text/event-stream" },
    signal: sse3Abort.signal
  });
  assert.equal(sse3.status, 200);
  sse3Abort.abort();
  await sse3.body?.cancel().catch(() => {});

  const stderr = getStderr();
  assert.doesNotMatch(stderr, /ERR_HTTP_HEADERS_SENT|uncaughtException|Unhandled/);
});
