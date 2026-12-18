import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  createFastSecurityAgentBridge,
  fastSecurityAgentConfigFromEnv,
  F16_WRAPPED_MODULES,
} from "../server/security-agent-bridge.mjs";

const SAMPLE_TOKEN = "dsasvc_" + "a".repeat(64);

function startMockAgent(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : null;
      const result = await handler({ method: req.method, url: req.url, headers: req.headers, body });
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(JSON.stringify(result.body));
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test("unconfigured bridge preserves existing FAST standalone behavior", async () => {
  assert.equal(fastSecurityAgentConfigFromEnv({}), null);
  const bridge = createFastSecurityAgentBridge(null);
  assert.equal(bridge.configured, false);
  assert.equal(bridge.wrappedModules.length, 7);
  assert.deepEqual(bridge.wrappedModules, F16_WRAPPED_MODULES);
  const cm = await bridge.checkOperation("mutation");
  assert.equal(cm.allowed, true);
  assert.equal(cm.enforced, false);
  const sb = await bridge.authorizeSandboxRun({ sandboxId: "s1" });
  assert.equal(sb.allowed, true);
  assert.equal(sb.enforced, false);
  const red = await bridge.redactForAi("Authorization: Bearer supersecret123", ["supersecret123"]);
  assert.equal(red.ok, true);
  assert.ok(!red.text.includes("supersecret123"));
});

test("configured bridge gates sandbox via countermeasure + F1 /v1/authorize and fails closed", async () => {
  const calls = [];
  const mock = await startMockAgent(({ method, url, headers, body }) => {
    calls.push({ method, url, auth: headers.authorization, body });
    if (url.startsWith("/v1/check")) {
      return { status: 200, body: { allowed: true, reason: "ok" } };
    }
    if (url === "/v1/authorize") {
      return {
        status: 200,
        body: { verdict: "allow", reason: "allowed", execution_id: body.execution_id, policy_version: 3 },
      };
    }
    if (url === "/v1/broker/redact") {
      return { status: 200, body: { text: body.text.replace("vault-secret", "[REDACTED]"), redacted: true } };
    }
    if (url === "/v1/audit/events") {
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: "not-found" } };
  });

  try {
    const localRecorded = [];
    const bridge = createFastSecurityAgentBridge(
      { url: mock.url, token: SAMPLE_TOKEN },
      { localAuthAudit: { record: async (e) => localRecorded.push(e) } }
    );
    const decision = await bridge.authorizeSandboxRun({ sandboxId: "verify-1", executionId: "exec-fast-1" });
    assert.equal(decision.allowed, true);
    assert.equal(decision.verdict, "allow");
    assert.equal(decision.authoritative, true);
    assert.equal(decision.policyVersion, 3);

    const red = await bridge.redactForAi("token=vault-secret sk-proj-1234567890abcdef");
    assert.equal(red.ok, true);
    assert.equal(red.redacted, true);
    assert.ok(!red.text.includes("vault-secret"));
    assert.ok(!red.text.includes("sk-proj-1234567890abcdef"));

    const audit = await bridge.recordAuthAudit({ method: "passkey", outcome: "success", local: true, correlationId: "corr-1" });
    assert.equal(audit.local, true);
    assert.equal(audit.securityAgent, true);
    assert.equal(localRecorded.length, 1);
  } finally {
    await mock.close();
  }

  // After mock closes, bridge must fail closed
  const closedBridge = createFastSecurityAgentBridge({ url: mock.url, token: SAMPLE_TOKEN });
  const denied = await closedBridge.authorizeSandboxRun({ sandboxId: "verify-2" });
  assert.equal(denied.allowed, false);
  assert.equal(denied.enforced, true);
  const failedRedact = await closedBridge.redactForAi("secret");
  assert.equal(failedRedact.ok, false);
});

test("non-loopback URL is rejected fail-closed", async () => {
  const bridge = createFastSecurityAgentBridge({ url: "http://example.com:8790", token: SAMPLE_TOKEN });
  const res = await bridge.authorizeExecution({
    action: "execute",
    resource: { kind: "project", id: "p1", module: "fast" },
  });
  assert.equal(res.allowed, false);
  assert.equal(res.reason, "invalid_agent_url");
});
