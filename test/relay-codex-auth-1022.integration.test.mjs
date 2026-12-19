import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const password = "issue-1022-auth-password-1234";

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForReady(child, timeoutMs = 8000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not become ready: ${output}`)), timeoutMs);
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
      reject(new Error(`Server exited early with code ${code}: ${output}`));
    });
  });
}

async function assertUnauthorized(origin, path, init = {}) {
  const res = await fetch(`${origin}${path}`, init);
  assert.equal(res.status, 401, `${init.method || "GET"} ${path} should require auth`);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.error, "Authentication required");
}

test("OpenCode relay and Codex endpoints require common auth (#1022)", async () => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-1022-"));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: password
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForReady(child);

    // OpenCode relay: unauthenticated read, write, and SSE must be rejected.
    await assertUnauthorized(origin, "/api/opencode/api/session");
    await assertUnauthorized(origin, "/api/opencode/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    await assertUnauthorized(origin, "/api/opencode/api/event", {
      headers: { accept: "text/event-stream" }
    });

    // Codex endpoints: unauthenticated health, rpc, approval, upload, and events (SSE).
    await assertUnauthorized(origin, "/api/codex/health");
    await assertUnauthorized(origin, "/api/codex/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "thread/list", params: {} })
    });
    await assertUnauthorized(origin, "/api/codex/approval", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    await assertUnauthorized(origin, "/api/codex/upload", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    await assertUnauthorized(origin, "/api/codex/events", {
      headers: { accept: "text/event-stream" }
    });

    // Invalid / revoked credentials must also be rejected.
    const badAuth = `Basic ${Buffer.from("devmoter:wrong-password-value").toString("base64")}`;
    await assertUnauthorized(origin, "/api/opencode/api/session", {
      headers: { authorization: badAuth }
    });
    await assertUnauthorized(origin, "/api/codex/health", {
      headers: { authorization: badAuth }
    });
    await assertUnauthorized(origin, "/api/codex/rpc", {
      method: "POST",
      headers: {
        cookie: "devmoter_session=revoked-or-invalid-token",
        "content-type": "application/json"
      },
      body: JSON.stringify({ method: "thread/list", params: {} })
    });
    await assertUnauthorized(origin, "/api/codex/events", {
      headers: {
        cookie: "devmoter_session=revoked-or-invalid-token",
        accept: "text/event-stream"
      }
    });
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit").catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});
