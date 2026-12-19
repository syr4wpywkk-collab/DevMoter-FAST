import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createLocalObservability,
  validateExportTarget,
} from "../server/local-observability.mjs";

test("disabled by default does not record or export", async () => {
  const obs = createLocalObservability();
  assert.equal(obs.enabled, false);
  assert.equal(obs.exportEnabled, false);
  assert.equal(obs.recordEvent({ runId: "r1", outcome: "ok" }), null);
  const res = await obs.flush();
  assert.deepEqual(res, { exported: 0, dropped: 0 });
});

test("redacts secrets and strips forbidden sensitive keys", () => {
  const secret = "sk-test-super-secret-value-123456";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-obs-"));
  const logFile = path.join(tmpDir, "diag.jsonl");
  try {
    const obs = createLocalObservability({
      enabled: true,
      secrets: [secret],
      logFile,
    });
    const entry = obs.recordEvent({
      runId: "run-1",
      sessionId: "sess-1",
      operationId: "op-1",
      latencyMs: 12,
      outcome: "error",
      errorClass: "auth",
      message: `failed with authorization: Bearer ${secret} and ${secret}`,
      attributes: {
        prompt: "user prompt should never be logged",
        response: "assistant response should never be logged",
        attachment: "binary-data",
        hostPath: "/etc/passwd",
        token: secret,
        component: "gateway",
      },
    });
    assert.equal(entry.kind, "diagnostic");
    assert.equal(entry.message.includes(secret), false);
    assert.equal(entry.attributes.prompt, undefined);
    assert.equal(entry.attributes.response, undefined);
    assert.equal(entry.attributes.attachment, undefined);
    assert.equal(entry.attributes.hostPath, undefined);
    assert.equal(entry.attributes.token, undefined);
    assert.equal(entry.attributes.component, "gateway");

    const fileContent = fs.readFileSync(logFile, "utf8");
    assert.equal(fileContent.includes(secret), false);
    assert.equal(fileContent.includes("user prompt"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("enforces attribute cardinality cap", () => {
  const obs = createLocalObservability({
    enabled: true,
    maxAttributeCardinality: 2,
  });
  const e1 = obs.recordEvent({ attributes: { route: "/a" } });
  const e2 = obs.recordEvent({ attributes: { route: "/b" } });
  const e3 = obs.recordEvent({ attributes: { route: "/c" } });
  assert.equal(e1.attributes.route, "/a");
  assert.equal(e2.attributes.route, "/b");
  assert.equal(e3.attributes.route, "other");
});

test("validateExportTarget blocks external export by default and requires https when enabled", () => {
  assert.equal(validateExportTarget("http://127.0.0.1:4318/v1/traces").hostname, "127.0.0.1");
  assert.throws(() => validateExportTarget("https://example.com/v1/traces"));
  assert.throws(() => validateExportTarget("http://example.com/v1/traces", { allowExternal: true }));
  assert.throws(() => validateExportTarget("https://user:pass@example.com/v1/traces", { allowExternal: true }));
  assert.equal(
    validateExportTarget("https://example.com/v1/traces", { allowExternal: true }).hostname,
    "example.com"
  );
});

test("enforces backpressure queue cap and handles collector failure without throwing", async () => {
  const errors = [];
  const secret = "collector-secret-999";
  const obs = createLocalObservability({
    enabled: true,
    exportEnabled: true,
    exportUrl: "http://127.0.0.1:4318/v1/logs",
    maxQueueSize: 2,
    secrets: [secret],
    exporter: async () => {
      throw new Error(`connection refused ${secret}`);
    },
    onError: (msg) => errors.push(msg),
  });

  obs.recordEvent({ operationId: "1" });
  obs.recordEvent({ operationId: "2" });
  const dropped = obs.recordEvent({ operationId: "3" });
  assert.equal(dropped, null);
  assert.equal(obs.stats().droppedEvents, 1);

  const res = await obs.flush();
  assert.equal(res.exported, 0);
  assert.equal(res.dropped, 3);
  assert.equal(obs.stats().sinkErrors, 1);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].includes(secret), false);
});

test("readEvents fails closed when unauthorized", () => {
  const obs = createLocalObservability({ enabled: true });
  obs.recordEvent({ runId: "r1" });
  const denied = obs.readEvents({ authorized: false });
  assert.equal(denied.ok, false);
  assert.equal(denied.error, "unauthorized");
  assert.deepEqual(denied.events, []);

  const allowed = obs.readEvents({ authorized: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.events.length, 1);
});
