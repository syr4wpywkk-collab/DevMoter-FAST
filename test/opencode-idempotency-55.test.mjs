import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureIdempotentResponse,
  createOpenCodeIdempotencyStore,
  extractIdempotencyKey,
  replayIdempotentResponse,
  resolveIdempotencyPrincipal
} from "../server/opencode-idempotency.mjs";
import { ExternalAuth } from "../server/external-auth.mjs";
import { DevMoterClient } from "../sdk/index.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function freePort() {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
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

test("extractIdempotencyKey requires non-empty valid key and rejects malformed/conflicting values", () => {
  assert.equal(extractIdempotencyKey({}).ok, false);
  assert.equal(extractIdempotencyKey({}).code, "IDEMPOTENCY_KEY_REQUIRED");
  assert.equal(extractIdempotencyKey({ "x-pocket-operation-id": "   " }).code, "IDEMPOTENCY_KEY_REQUIRED");

  assert.equal(extractIdempotencyKey({ "x-pocket-operation-id": "a".repeat(161) }).code, "IDEMPOTENCY_KEY_INVALID");
  assert.equal(extractIdempotencyKey({ "x-pocket-operation-id": "bad\nkey" }).code, "IDEMPOTENCY_KEY_INVALID");
  assert.equal(extractIdempotencyKey({ "x-pocket-operation-id": ["k1", "k2"] }).code, "IDEMPOTENCY_KEY_INVALID");
  assert.equal(
    extractIdempotencyKey(
      { "x-pocket-operation-id": "k1, k2" },
      { rawHeaders: ["X-Pocket-Operation-Id", "k1", "x-pocket-operation-id", "k2"] }
    ).code,
    "IDEMPOTENCY_KEY_INVALID"
  );
  assert.equal(
    extractIdempotencyKey(
      { "idempotency-key": "k1, k2" },
      { rawHeaders: ["Idempotency-Key", "k1", "idempotency-key", "k2"] }
    ).code,
    "IDEMPOTENCY_KEY_INVALID"
  );
  assert.equal(
    extractIdempotencyKey({ "x-pocket-operation-id": "k1", "idempotency-key": "k2" }).code,
    "IDEMPOTENCY_KEY_INVALID"
  );

  assert.deepEqual(extractIdempotencyKey({ "x-pocket-operation-id": "op-123" }), { ok: true, key: "op-123" });
  assert.deepEqual(extractIdempotencyKey({ "idempotency-key": "idem-456" }), { ok: true, key: "idem-456" });
  assert.deepEqual(
    extractIdempotencyKey({ "x-pocket-operation-id": "same", "idempotency-key": "same" }),
    { ok: true, key: "same" }
  );
});

test("resolveIdempotencyPrincipal isolates principals across auth mechanisms and subjects", () => {
  assert.equal(resolveIdempotencyPrincipal({}), null);
  assert.equal(
    resolveIdempotencyPrincipal({ basicAuthenticated: true, basicUsername: "alice" }),
    "basic:alice"
  );
  assert.equal(
    resolveIdempotencyPrincipal({
      ownerSession: { provider: "github", identity: { provider: "github", subject: "user-1" }, ownerId: "o1" }
    }),
    "owner:github:user-1"
  );
  assert.equal(
    resolveIdempotencyPrincipal({
      ownerSession: { provider: "github", identity: { provider: "github", subject: "user-2" }, ownerId: "o1" }
    }),
    "owner:github:user-2"
  );
  assert.equal(
    resolveIdempotencyPrincipal({ ssoSession: { sub: "sso-sub-1" } }),
    "sso:sso-sub-1"
  );
});

test("createOpenCodeIdempotencyStore replays completed responses, blocks in-flight duplicates, and isolates principals", () => {
  const store = createOpenCodeIdempotencyStore({ ttlMs: 1000, inFlightTtlMs: 500, maxEntries: 10, maxResponseBytes: 64 });

  const first = store.begin("owner:github:alice", "POST:/api/session", "op-1", 100);
  assert.equal(first.status, "execute");

  // Same principal while in-flight is rejected as in_progress.
  assert.equal(store.begin("owner:github:alice", "POST:/api/session", "op-1", 110).status, "in_progress");

  // Different principal with same key and route is isolated and executes independently.
  const bob = store.begin("owner:github:bob", "POST:/api/session", "op-1", 110);
  assert.equal(bob.status, "execute");

  // Complete Alice's operation (unsafe headers like set-cookie are stripped).
  store.complete(first.compositeKey, first.token, {
    statusCode: 200,
    headers: { "content-type": "application/json; charset=utf-8", "set-cookie": "secret=1" },
    body: Buffer.from(JSON.stringify({ id: "ses_alice" }))
  }, 120);

  // Replay returns Alice's exact cached response without set-cookie.
  const replay = store.begin("owner:github:alice", "POST:/api/session", "op-1", 130);
  assert.equal(replay.status, "replay");
  assert.equal(replay.response.statusCode, 200);
  assert.equal(replay.response.headers["set-cookie"], undefined);
  assert.equal(replay.response.body.toString("utf8"), JSON.stringify({ id: "ses_alice" }));

  // Different route for Alice does not collide.
  assert.equal(store.begin("owner:github:alice", "POST:/api/session/ses_alice/prompt", "op-1", 130).status, "execute");

  // 5xx response releases the key so transient errors are retryable.
  store.complete(bob.compositeKey, bob.token, {
    statusCode: 503,
    headers: { "content-type": "application/json" },
    body: Buffer.from('{"error":"unavailable"}')
  }, 140);
  assert.equal(store.begin("owner:github:bob", "POST:/api/session", "op-1", 150).status, "execute");

  // Oversized response becomes unreplayable instead of caching unbounded memory.
  const big = store.begin("basic:devmoter", "POST:/api/session", "op-big", 150);
  store.complete(big.compositeKey, big.token, {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: Buffer.alloc(128, "a"),
    oversized: true
  }, 160);
  assert.equal(store.begin("basic:devmoter", "POST:/api/session", "op-big", 170).status, "unreplayable");

  // TTL expiration clears the cached entry.
  assert.equal(store.begin("owner:github:alice", "POST:/api/session", "op-1", 1200).status, "execute");
});

test("captureIdempotentResponse and replayIdempotentResponse preserve status, headers, and body", () => {
  const writes = [];
  let headStatus = null;
  let headHeaders = null;
  const mockRes = {
    statusCode: 200,
    writableEnded: false,
    getHeaders() {
      return { "x-content-type-options": "nosniff" };
    },
    writeHead(status, headers) {
      headStatus = status;
      headHeaders = headers;
      this.statusCode = status;
    },
    write(chunk) {
      writes.push(Buffer.from(chunk));
    },
    end(chunk) {
      if (chunk) writes.push(Buffer.from(chunk));
      this.writableEnded = true;
    }
  };

  const capture = captureIdempotentResponse(mockRes);
  mockRes.writeHead(201, { "content-type": "application/json; charset=utf-8" });
  mockRes.write('{"ok":');
  mockRes.end("true}");
  const captured = capture.finalize();

  assert.equal(captured.finished, true);
  assert.equal(captured.statusCode, 201);
  assert.equal(captured.body.toString("utf8"), '{"ok":true}');
  assert.equal(headStatus, 201);
  assert.equal(headHeaders["content-type"], "application/json; charset=utf-8");

  let replayedStatus = null;
  let replayedHeaders = null;
  let replayedBody = null;
  const replayRes = {
    writeHead(status, headers) {
      replayedStatus = status;
      replayedHeaders = headers;
    },
    end(body) {
      replayedBody = body;
    }
  };
  replayIdempotentResponse(replayRes, captured, { "referrer-policy": "no-referrer" });
  assert.equal(replayedStatus, 201);
  assert.equal(replayedHeaders["x-idempotent-replayed"], "true");
  assert.equal(replayedHeaders["cache-control"], "no-store");
  assert.equal(replayedHeaders["referrer-policy"], "no-referrer");
  assert.equal(replayedBody.toString("utf8"), '{"ok":true}');
});

test("server.mjs enforces principal-scoped idempotency key requirement and replays results for OpenCode mutations", async () => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-oc-idempotency-55-"));
  const authPassword = "idempotency-55-test-password";
  const received = [];
  let createCounter = 0;
  let promptCounter = 0;
  let releaseDelayedCreate = null;

  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = req.url.split("?")[0];
    const text = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    received.push({ method: req.method, path, body });

    if (req.method === "GET" && path === "/api/location") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ directory: home }));
      return;
    }
    if (req.method === "GET" && path === "/api/info") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: "2.0.9", pid: 1, urls: [] }));
      return;
    }
    if (req.method === "GET" && path === "/api/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([]));
      return;
    }
    if (req.method === "POST" && path === "/api/session") {
      if (body?.delay) {
        await new Promise(resolve => {
          releaseDelayedCreate = resolve;
        });
      }
      const id = `ses_${++createCounter}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id, agent: body?.agent || "build", seq: createCounter }));
      return;
    }
    if (req.method === "GET" && /^\/api\/session\/ses_\d+$/.test(path)) {
      const id = path.split("/").pop();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { id, agent: "build" } }));
      return;
    }
    if (req.method === "POST" && /^\/api\/session\/ses_\d+\/prompt$/.test(path)) {
      const seq = ++promptCounter;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { id: `msg_${seq}`, type: "user" } }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });

  const upstreamPort = await listen(upstream);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Provision a second authenticated principal (owner session) in the same HOME config dir.
  const externalAuth = new ExternalAuth({
    configDir: join(home, ".config", "opencode-pocket"),
    publicOrigin: baseUrl
  });
  const ownerSessionReq = { headers: { host: `127.0.0.1:${port}` }, socket: { encrypted: false } };
  const ownerCreated = await externalAuth.createSession(
    ownerSessionReq,
    { provider: "passkey", subject: "alice-55", login: "alice", name: "Alice" },
    { assurance: "passkey" }
  );
  const ownerCookie = ownerCreated.cookie.split(";", 1)[0];

  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      OPENCODE_URL: `http://127.0.0.1:${upstreamPort}`,
      OPENCODE_DIRECTORY: home,
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: authPassword,
      DEVMOTER_SANDBOX: "off"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  const basicAuth = `Basic ${Buffer.from(`devmoter:${authPassword}`).toString("base64")}`;
  const callBasic = (method, path, { body, headers = {} } = {}) => fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: basicAuth,
      origin: baseUrl,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000)
  });

  const callOwner = (method, path, { body, headers = {} } = {}) => fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      cookie: ownerCookie,
      origin: baseUrl,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(5000)
  });

  try {
    await waitForReady(child);

    // 1. Read requests (GET) do not require an idempotency key.
    const getRes = await callBasic("GET", "/api/opencode/session");
    assert.equal(getRes.status, 200);
    assert.deepEqual(await getRes.json(), []);

    // 2. Mutation requests without an idempotency key are rejected with 400 before reaching upstream.
    const missingProxy = await callBasic("POST", "/api/opencode/session", { body: { agent: "build" } });
    assert.equal(missingProxy.status, 400);
    assert.equal((await missingProxy.json()).code, "IDEMPOTENCY_KEY_REQUIRED");

    const blankProxy = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "x-pocket-operation-id": "   " }
    });
    assert.equal(blankProxy.status, 400);
    assert.equal((await blankProxy.json()).code, "IDEMPOTENCY_KEY_REQUIRED");

    const missingAdapter = await callBasic("POST", "/api/opencode/session/ses_1/prompt", {
      body: { text: "hello" }
    });
    assert.equal(missingAdapter.status, 400);
    assert.equal((await missingAdapter.json()).code, "IDEMPOTENCY_KEY_REQUIRED");

    const tooLong = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "x-pocket-operation-id": "k".repeat(161) }
    });
    assert.equal(tooLong.status, 400);
    assert.equal((await tooLong.json()).code, "IDEMPOTENCY_KEY_INVALID");

    // Duplicate same-name idempotency headers (joined by Node's req.headers) are rejected via rawHeaders.
    const dupHeaderResult = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ agent: "build" });
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/api/opencode/session",
        method: "POST",
        headers: {
          authorization: basicAuth,
          origin: baseUrl,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(payload)),
          "x-pocket-operation-id": ["dup-1", "dup-2"]
        }
      }, res => {
        const chunks = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
        });
      });
      req.on("error", reject);
      req.end(payload);
    });
    assert.equal(dupHeaderResult.status, 400);
    assert.equal(dupHeaderResult.body.code, "IDEMPOTENCY_KEY_INVALID");

    assert.equal(received.filter(r => r.method === "POST").length, 0);

    // 3. Proxy mutation with idempotency key succeeds and replays the exact result on retry.
    const create1 = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "x-pocket-operation-id": "op-session-create-1" }
    });
    assert.equal(create1.status, 200);
    assert.equal(create1.headers.get("x-idempotent-replayed"), null);
    const createdBody1 = await create1.json();
    assert.equal(createdBody1.id, "ses_1");
    assert.equal(createCounter, 1);

    const create1Replay = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "x-pocket-operation-id": "op-session-create-1" }
    });
    assert.equal(create1Replay.status, 200);
    assert.equal(create1Replay.headers.get("x-idempotent-replayed"), "true");
    assert.deepEqual(await create1Replay.json(), createdBody1);
    assert.equal(createCounter, 1, "replayed request must not hit upstream again");

    // 4. Adapter-owned mutation (prompt) also caches and replays its result without duplicate upstream execution.
    const prompt1 = await callBasic("POST", "/api/opencode/session/ses_1/prompt", {
      body: { text: "hello world", agent: "build" },
      headers: { "x-pocket-operation-id": "op-prompt-1" }
    });
    assert.equal(prompt1.status, 200);
    assert.deepEqual(await prompt1.json(), { ok: true });
    assert.equal(promptCounter, 1);

    const prompt1Replay = await callBasic("POST", "/api/opencode/session/ses_1/prompt", {
      body: { text: "hello world", agent: "build" },
      headers: { "x-pocket-operation-id": "op-prompt-1" }
    });
    assert.equal(prompt1Replay.status, 200);
    assert.equal(prompt1Replay.headers.get("x-idempotent-replayed"), "true");
    assert.deepEqual(await prompt1Replay.json(), { ok: true });
    assert.equal(promptCounter, 1, "replayed prompt must not execute twice upstream");

    // 5. Principal isolation: a different authenticated principal using the exact same key does not receive Basic user's result.
    const ownerCreate = await callOwner("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "x-pocket-operation-id": "op-session-create-1" }
    });
    assert.equal(ownerCreate.status, 200);
    assert.equal(ownerCreate.headers.get("x-idempotent-replayed"), null);
    const ownerBody = await ownerCreate.json();
    assert.equal(ownerBody.id, "ses_2", "different principal must execute independently");
    assert.equal(createCounter, 2);

    // Replaying as the owner principal replays the owner's own result (ses_2), never basic's (ses_1).
    const ownerReplay = await callOwner("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "x-pocket-operation-id": "op-session-create-1" }
    });
    assert.equal(ownerReplay.status, 200);
    assert.equal(ownerReplay.headers.get("x-idempotent-replayed"), "true");
    assert.deepEqual(await ownerReplay.json(), ownerBody);
    assert.equal(createCounter, 2);

    // 6. Standard Idempotency-Key header is also accepted and replayed.
    const stdCreate = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "idempotency-key": "std-idem-key-1" }
    });
    assert.equal(stdCreate.status, 200);
    const stdBody = await stdCreate.json();
    assert.equal(stdBody.id, "ses_3");

    const stdReplay = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build" },
      headers: { "idempotency-key": "std-idem-key-1" }
    });
    assert.equal(stdReplay.status, 200);
    assert.equal(stdReplay.headers.get("x-idempotent-replayed"), "true");
    assert.deepEqual(await stdReplay.json(), stdBody);
    assert.equal(createCounter, 3);

    // 6b. SDK client passing standard Idempotency-Key succeeds without header conflict and replays cleanly.
    const sdkClient = new DevMoterClient({ baseUrl, username: "devmoter", password: authPassword });
    const sdkFirst = await sdkClient.request("/api/opencode/session", {
      method: "POST",
      body: { agent: "build" },
      headers: { "Idempotency-Key": "sdk-idem-key-1" }
    });
    assert.equal(sdkFirst.id, "ses_4");
    assert.equal(createCounter, 4);

    const sdkReplay = await sdkClient.request("/api/opencode/session", {
      method: "POST",
      body: { agent: "build" },
      headers: { "Idempotency-Key": "sdk-idem-key-1" }
    });
    assert.deepEqual(sdkReplay, sdkFirst);
    assert.equal(createCounter, 4);

    // 7. Concurrent duplicate while in-flight returns 409 without double execution; once completed, retry replays the result.
    const inFlightPromise = callBasic("POST", "/api/opencode/session", {
      body: { agent: "build", delay: true },
      headers: { "x-pocket-operation-id": "op-inflight-1" }
    });
    // Wait until upstream has received the delayed request.
    const deadline = Date.now() + 3000;
    while (!releaseDelayedCreate && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(releaseDelayedCreate, "upstream should have received the delayed create request");

    const concurrentRes = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build", delay: true },
      headers: { "x-pocket-operation-id": "op-inflight-1" }
    });
    assert.equal(concurrentRes.status, 409);
    const concurrentBody = await concurrentRes.json();
    assert.equal(concurrentBody.duplicate, true);
    assert.equal(concurrentBody.outcome, "in_progress");
    assert.equal(concurrentBody.code, "IDEMPOTENCY_IN_PROGRESS");

    releaseDelayedCreate();
    const firstDone = await inFlightPromise;
    assert.equal(firstDone.status, 200);
    const firstDoneBody = await firstDone.json();
    assert.equal(firstDoneBody.id, "ses_5");
    assert.equal(createCounter, 5);

    const afterDoneReplay = await callBasic("POST", "/api/opencode/session", {
      body: { agent: "build", delay: true },
      headers: { "x-pocket-operation-id": "op-inflight-1" }
    });
    assert.equal(afterDoneReplay.status, 200);
    assert.equal(afterDoneReplay.headers.get("x-idempotent-replayed"), "true");
    assert.deepEqual(await afterDoneReplay.json(), firstDoneBody);
    assert.equal(createCounter, 5);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([once(child, "exit"), new Promise(resolve => setTimeout(resolve, 1500))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await new Promise(resolve => upstream.close(resolve));
    await rm(home, { recursive: true, force: true });
  }
});
