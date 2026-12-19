// FX09 release gate checks for performance budgets, real-device matrix, and negative security matrix (#974).
export const PERF_BUDGETS = Object.freeze({
  initialJsGzipDeltaMaxBytes: 100 * 1024, // 100 KiB
  p95RegressionMaxPct: 10,
  idleRssRegressionMaxPct: 15,
});

export const REQUIRED_DEVICES = Object.freeze([
  "ios-safari",
  "ios-wkwebview",
  "android",
  "chromebook-arm64",
  "pwa",
]);

export const REQUIRED_NEGATIVE_MATRIX = Object.freeze([
  "auth",
  "authz",
  "same-origin",
  "ws-ownership",
  "attachments",
  "events",
  "stop",
  "reconnect",
]);

function pctIncrease(baseline, after) {
  if (typeof baseline !== "number" || typeof after !== "number" || !Number.isFinite(baseline) || !Number.isFinite(after) || baseline <= 0) {
    return null;
  }
  return ((after - baseline) / baseline) * 100;
}

export function evaluatePerformanceGate(baseline, after, budgets = PERF_BUDGETS) {
  const violations = [];
  const initialJsGzipDeltaBytes =
    typeof baseline?.initialJsGzipBytes === "number" && typeof after?.initialJsGzipBytes === "number"
      ? after.initialJsGzipBytes - baseline.initialJsGzipBytes
      : null;

  if (initialJsGzipDeltaBytes === null) {
    violations.push("initialJsGzipBytes missing or invalid");
  } else if (initialJsGzipDeltaBytes > budgets.initialJsGzipDeltaMaxBytes) {
    violations.push(
      `initialJsGzipDelta ${initialJsGzipDeltaBytes} B exceeds ${budgets.initialJsGzipDeltaMaxBytes} B`
    );
  }

  const p95RegressionPct = pctIncrease(baseline?.p95Ms, after?.p95Ms);
  if (p95RegressionPct === null) {
    violations.push("p95Ms missing or invalid");
  } else if (p95RegressionPct > budgets.p95RegressionMaxPct) {
    violations.push(`p95 regression ${p95RegressionPct.toFixed(1)}% exceeds ${budgets.p95RegressionMaxPct}%`);
  }

  const idleRssRegressionPct = pctIncrease(baseline?.idleRssBytes, after?.idleRssBytes);
  if (idleRssRegressionPct === null) {
    violations.push("idleRssBytes missing or invalid");
  } else if (idleRssRegressionPct > budgets.idleRssRegressionMaxPct) {
    violations.push(`idle RSS regression ${idleRssRegressionPct.toFixed(1)}% exceeds ${budgets.idleRssRegressionMaxPct}%`);
  }

  return {
    ok: violations.length === 0,
    violations,
    metrics: { initialJsGzipDeltaBytes, p95RegressionPct, idleRssRegressionPct },
  };
}

export function evaluateDeviceGate(results = {}) {
  const missing = [];
  const unverified = [];
  const failed = [];

  for (const device of REQUIRED_DEVICES) {
    const entry = results[device];
    if (!entry) {
      missing.push(device);
      continue;
    }
    if (entry.source === "playwright-webkit") {
      unverified.push(`${device}: playwright-webkit cannot substitute for a real device`);
      continue;
    }
    if (entry.status === "pass") continue;
    if (entry.status === "fail") {
      failed.push(device);
    } else {
      unverified.push(`${device}: status=${entry.status ?? "pending"}`);
    }
  }

  return {
    ok: missing.length === 0 && unverified.length === 0 && failed.length === 0,
    missing,
    unverified,
    failed,
  };
}

export function evaluateNegativeMatrix(matrix = {}) {
  const missing = [];
  const failed = [];

  for (const category of REQUIRED_NEGATIVE_MATRIX) {
    const status = matrix[category];
    if (!status) {
      missing.push(category);
    } else if (status !== "pass") {
      failed.push(category);
    }
  }

  return {
    ok: missing.length === 0 && failed.length === 0,
    missing,
    failed,
  };
}

export function evaluateReleaseGate(report = {}) {
  const performance = evaluatePerformanceGate(report.baseline, report.after, report.budgets);
  const devices = evaluateDeviceGate(report.devices);
  const negativeMatrix = evaluateNegativeMatrix(report.negativeMatrix);
  const ok = performance.ok && devices.ok && negativeMatrix.ok;
  return {
    ok,
    holdRelease: !ok,
    performance,
    devices,
    negativeMatrix,
  };
}
