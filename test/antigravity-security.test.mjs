import assert from "node:assert/strict";
import test from "node:test";
import {
  createAntigravitySecurityCoordinator,
  createEmergencyStopController,
  redactAuditValue,
} from "../server/antigravity-security.mjs";

test("disabled by default allows execution and emits audit (AG-01 guard)", async () => {
  const audits = [];
  const coordinator = createAntigravitySecurityCoordinator({
    enabled: false,
    auditSink: (ev) => audits.push(ev),
  });

  let executed = false;
  const result = await coordinator.runGuarded(
    { executionId: "agy-disabled-1", metadata: { note: "ok" } },
    async () => {
      executed = true;
      return "done";
    }
  );

  assert.equal(executed, true);
  assert.equal(result, "done");
  assert.equal(audits.length, 2);
  assert.equal(audits[0].eventType, "pre_authorize");
  assert.equal(audits[1].eventType, "completed");
});

test("denial by Security Agent prevents execution and throws 403", async () => {
  const audits = [];
  const securityBridge = {
    async checkOperation() {
      return { allowed: true, reason: "ok" };
    },
    async authorizeExecution() {
      return { allowed: false, verdict: "deny", reason: "policy_denied", executionId: "agy-deny-1" };
    },
    async recordAuthAudit() {
      return { local: true, securityAgent: true };
    },
  };

  const coordinator = createAntigravitySecurityCoordinator({
    enabled: true,
    securityBridge,
    auditSink: (ev) => audits.push(ev),
  });

  let executed = false;
  await assert.rejects(
    () =>
      coordinator.runGuarded({ executionId: "agy-deny-1" }, async () => {
        executed = true;
      }),
    (err) => err.statusCode === 403 && err.code === "SECURITY_AGENT_DENIED"
  );

  assert.equal(executed, false);
  assert.equal(audits.at(-1)?.eventType, "denied");
  assert.equal(audits.at(-1)?.outcome, "deny");
});

test("enabled without bridge or defenseGate fails closed", async () => {
  const coordinator = createAntigravitySecurityCoordinator({ enabled: true });

  let executed = false;
  await assert.rejects(
    () =>
      coordinator.runGuarded({ executionId: "agy-unconf-1" }, async () => {
        executed = true;
      }),
    (err) => err.statusCode === 403 && err.code === "SECURITY_AGENT_UNCONFIGURED"
  );
  assert.equal(executed, false);
});

test("audit payload redacts secret keys and secret values", async () => {
  const localSecret = "super-secret-value-xyz-123";
  const redacted = redactAuditValue(
    {
      apiKey: "raw-key",
      nested: { token: "raw-token", password: "pw" },
      message: `Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def leak=${localSecret}`,
    },
    [localSecret]
  );

  assert.equal(redacted.apiKey, "[REDACTED]");
  assert.equal(redacted.nested.token, "[REDACTED]");
  assert.equal(redacted.nested.password, "[REDACTED]");
  assert.equal(redacted.message.includes(localSecret), false);
  assert.equal(redacted.message.includes("eyJhbGciOiJIUzI1NiJ9"), false);
});

test("independent Sentinel receives redacted events and triggers emergency stop", async () => {
  const sentinelEvents = [];
  const stopController = createEmergencyStopController();
  const stopNotices = [];
  stopController.onStop((snap) => stopNotices.push(snap));

  const coordinator = createAntigravitySecurityCoordinator({
    enabled: false,
    emergencyStop: stopController,
    localSecrets: ["sentinel-secret-999"],
    sentinel: {
      async reportEvent(ev) {
        sentinelEvents.push(ev);
      },
      async isEmergencyStopped() {
        return { stopped: false };
      },
    },
  });

  await coordinator.runGuarded(
    { executionId: "agy-s1", metadata: { apiKey: "abc", note: "sentinel-secret-999" } },
    async () => "ok"
  );
  assert.equal(sentinelEvents.length, 2);
  assert.equal(sentinelEvents[0].metadata.apiKey, "[REDACTED]");
  assert.equal(sentinelEvents[0].metadata.note.includes("sentinel-secret-999"), false);

  stopController.trigger("anomaly_detected");
  assert.equal(stopNotices.length, 1);
  assert.equal(stopNotices[0].reason, "anomaly_detected");

  let executed = false;
  await assert.rejects(
    () =>
      coordinator.runGuarded({ executionId: "agy-s2" }, async () => {
        executed = true;
      }),
    (err) => err.statusCode === 403 && err.code === "SENTINEL_EMERGENCY_STOP"
  );
  assert.equal(executed, false);
});

test("Sentinel emergency-stop check failure fails closed", async () => {
  const coordinator = createAntigravitySecurityCoordinator({
    enabled: false,
    sentinel: {
      async isEmergencyStopped() {
        throw new Error("sentinel unreachable");
      },
    },
    failClosedOnSentinelError: true,
  });

  await assert.rejects(
    () => coordinator.runGuarded({ executionId: "agy-s-err" }, async () => "should-not-run"),
    (err) => err.statusCode === 403 && err.code === "SENTINEL_EMERGENCY_STOP"
  );
});
