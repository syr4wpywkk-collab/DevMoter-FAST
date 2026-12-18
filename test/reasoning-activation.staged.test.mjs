import test from "node:test";
import assert from "node:assert/strict";
import { createStagedReasoningActivation } from "../server/reasoning-activation.staged.mjs";
import { runMultiApiChat } from "../server/multi-api.mjs";

test("candidate cannot be armed by caller or request", () => {
  const activation = createStagedReasoningActivation({ enabled: true });
  assert.equal(Object.hasOwn(activation, "enable"), false);
  assert.equal(Object.hasOwn(activation, "install"), false);
  const options = activation.options();
  assert.equal(options.stagedReasoningEnabled, true);
  assert.ok(Object.isFrozen(options));
  assert.ok(Object.isFrozen(options.stagedReasoningGuard));
  assert.throws(() => options.stagedReasoningGuard.assert({}, "model", "high"), /unavailable/);
});

test("shutdown denies existing and subsequent candidate options", () => {
  const activation = createStagedReasoningActivation();
  const old = activation.options();
  activation.shutdown();
  activation.shutdown();
  for (const options of [old, activation.options()]) {
    assert.throws(() => options.stagedReasoningGuard.assert({}, "model", "low"), /unavailable/);
  }
});

test("explicit reasoning on candidate path never sends upstream", async () => {
  const activation = createStagedReasoningActivation();
  let calls = 0;
  const provider = { id: "fixture", name: "fixture", presetId: "openai", protocol: "openai-compatible", baseUrl: "https://example.invalid/v1", apiKey: "fixture-not-a-secret", models: ["fixture-model"] };
  await assert.rejects(runMultiApiChat([provider], {
    providerId: provider.id, model: "fixture-model", reasoning: "high",
    messages: [{ role: "user", content: "fixture" }]
  }, async () => { calls++; throw new Error("unexpected fetch"); }, activation.options()), /Staged reasoning unavailable|Reasoning mode is not supported/);
  assert.equal(calls, 0);
});
