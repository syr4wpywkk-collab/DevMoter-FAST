import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectAntigravity, runAntigravityPrompt } from "../server/antigravity-adapter.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

async function freePort() {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

test("missing agy is explicit in adapter health and prompt execution", async () => {
  const missing = join(tmpdir(), "definitely-missing-agy-binary");
  const health = await inspectAntigravity({ bin: missing });
  assert.equal(health.installed, false);
  assert.equal(health.auth.state, "unknown");
  assert.match(health.guidance, /Install Antigravity CLI/);
  await assert.rejects(runAntigravityPrompt({ prompt: "hi", cwd: tmpdir(), bin: missing }), error => error.code === "not_installed");
});

const vendorQrAvailable = existsSync(join(repoRoot, "vendor/qrcode-generator/qrcode.mjs"));

test("server reports Antigravity health as 503 not installed and keeps guidance in the API", { skip: !vendorQrAvailable && "vendor/qrcode-generator is not present in this sparse checkout" }, async () => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-agy-missing-"));
  const authPassword = "agy-missing-password-123";
  const port = await freePort();
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      OPENCODE_URL: "http://127.0.0.1:9",
      CODEX_CWD: home,
      AGY_BIN: join(home, "no-such-agy"),
      ANTIGRAVITY_BIN: join(home, "no-such-agy"),
      DEVMOTER_AUTH_PASSWORD: authPassword
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  try {
    let output = "";
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server not ready: ${output}`)), 20_000);
      child.stderr.on("data", chunk => { output += chunk; });
      child.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("DevMoter FAST:")) { clearTimeout(timer); resolve(); }
      });
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`exited ${code}: ${output}`)); });
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    const authorization = `Basic ${Buffer.from(`devmoter:${authPassword}`).toString("base64")}`;
    const bootstrapResponse = await fetch(`${baseUrl}/api/devices/bootstrap`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ label: "antigravity-not-installed-test" })
    });
    assert.equal(bootstrapResponse.status, 201);
    const cookie = bootstrapResponse.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie, "expected paired device session cookie");
    const authedHeaders = { authorization, cookie };

    const response = await fetch(`${baseUrl}/api/antigravity/health`, { headers: authedHeaders });
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(payload.installed, false);
    assert.equal(payload.auth.state, "unknown");
    assert.match(payload.guidance, /Install Antigravity CLI/);

    const pluginsResponse = await fetch(`${baseUrl}/api/antigravity/plugins`, { headers: authedHeaders });
    assert.equal(pluginsResponse.status, 404);
    assert.equal((await pluginsResponse.json()).code, "not_installed");

    const health = await (await fetch(`${baseUrl}/api/health`, { headers: { authorization } })).json();
    assert.equal(health.backends.antigravity.online, false);
    assert.equal(health.backends.antigravity.installed, false);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit").catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});
