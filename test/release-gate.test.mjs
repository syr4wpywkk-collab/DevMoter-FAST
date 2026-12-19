import test from "node:test";
import assert from "node:assert/strict";
import {
  PERF_BUDGETS,
  REQUIRED_DEVICES,
  REQUIRED_NEGATIVE_MATRIX,
  evaluatePerformanceGate,
  evaluateDeviceGate,
  evaluateNegativeMatrix,
  evaluateReleaseGate,
} from "../scripts/release-gate.mjs";

const passingBaseline = {
  initialJsGzipBytes: 400_000,
  p95Ms: 200,
  idleRssBytes: 100 * 1024 * 1024,
};

const passingDevices = Object.fromEntries(
  REQUIRED_DEVICES.map((d) => [d, { status: "pass", source: "real-device" }])
);

const passingMatrix = Object.fromEntries(
  REQUIRED_NEGATIVE_MATRIX.map((c) => [c, "pass"])
);

test("evaluatePerformanceGate passes within budgets", () => {
  const after = {
    initialJsGzipBytes: passingBaseline.initialJsGzipBytes + PERF_BUDGETS.initialJsGzipDeltaMaxBytes,
    p95Ms: 220, // +10%
    idleRssBytes: passingBaseline.idleRssBytes * 1.15, // +15%
  };
  const result = evaluatePerformanceGate(passingBaseline, after);
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test("evaluatePerformanceGate fails when exceeding budgets or missing metrics", () => {
  const after = {
    initialJsGzipBytes: passingBaseline.initialJsGzipBytes + PERF_BUDGETS.initialJsGzipDeltaMaxBytes + 1,
    p95Ms: 221,
    idleRssBytes: passingBaseline.idleRssBytes * 1.16,
  };
  const result = evaluatePerformanceGate(passingBaseline, after);
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 3);

  const missing = evaluatePerformanceGate({}, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.violations.length, 3);
});

test("evaluateDeviceGate rejects missing, pending, and playwright-webkit substitute", () => {
  const result = evaluateDeviceGate({
    "ios-safari": { status: "pass", source: "playwright-webkit" },
    "ios-wkwebview": { status: "pending" },
    android: { status: "fail" },
    "chromebook-arm64": { status: "pass", source: "real-device" },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ["pwa"]);
  assert.deepEqual(result.failed, ["android"]);
  assert.equal(result.unverified.length, 2);
});

test("evaluateNegativeMatrix requires every category to pass", () => {
  assert.equal(evaluateNegativeMatrix(passingMatrix).ok, true);

  const partial = { ...passingMatrix, authz: "fail" };
  delete partial.reconnect;
  const result = evaluateNegativeMatrix(partial);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, ["reconnect"]);
  assert.deepEqual(result.failed, ["authz"]);
});

test("evaluateReleaseGate holds release unless all gates pass", () => {
  const pass = evaluateReleaseGate({
    baseline: passingBaseline,
    after: passingBaseline,
    devices: passingDevices,
    negativeMatrix: passingMatrix,
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.holdRelease, false);

  const hold = evaluateReleaseGate({
    baseline: passingBaseline,
    after: passingBaseline,
    devices: { ...passingDevices, pwa: { status: "pending" } },
    negativeMatrix: passingMatrix,
  });
  assert.equal(hold.ok, false);
  assert.equal(hold.holdRelease, true);
});
