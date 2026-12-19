import test from "node:test";
import assert from "node:assert/strict";
import {
  ANTIGRAVITY_MIN_VERSION,
  parseAntigravityVersion,
  evaluateAntigravityVersion,
  inspectAntigravity
} from "../server/antigravity-adapter.mjs";

test("parseAntigravityVersion extracts major.minor.patch from common formats", () => {
  assert.deepEqual(parseAntigravityVersion("1.2.3"), { major: 1, minor: 2, patch: 3, raw: "1.2.3" });
  assert.deepEqual(parseAntigravityVersion("agy v0.4.12-beta.1"), { major: 0, minor: 4, patch: 12, raw: "0.4.12" });
  assert.equal(parseAntigravityVersion(""), null);
  assert.equal(parseAntigravityVersion("unknown"), null);
  assert.equal(parseAntigravityVersion(null), null);
});

test("evaluateAntigravityVersion distinguishes supported, unsupported_version, and unknown_version", () => {
  const supported = evaluateAntigravityVersion("1.0.0", "0.2.0");
  assert.equal(supported.status, "supported");
  assert.equal(supported.supported, true);
  assert.equal(supported.capabilities.streamJson, true);
  assert.equal(supported.capabilities.models, true);

  const unsupported = evaluateAntigravityVersion("0.1.9", "0.2.0");
  assert.equal(unsupported.status, "unsupported_version");
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.capabilities.streamJson, false);
  assert.equal(unsupported.minVersion, "0.2.0");

  const unknown = evaluateAntigravityVersion("dev-build", "0.2.0");
  assert.equal(unknown.status, "unknown_version");
  assert.equal(unknown.supported, false);
  assert.equal(unknown.capabilities.streamJson, false);
});

test("inspectAntigravity reports not_installed without throwing for missing binary", async () => {
  const result = await inspectAntigravity({
    bin: "agy-does-not-exist-1057",
    env: { PATH: "" }
  });
  assert.equal(result.installed, false);
  assert.equal(result.status, "not_installed");
  assert.equal(result.supported, false);
  assert.equal(result.minVersion, ANTIGRAVITY_MIN_VERSION);
  assert.equal(result.capabilities.streamJson, false);
  assert.ok(result.code);
  assert.ok(result.guidance);
});
