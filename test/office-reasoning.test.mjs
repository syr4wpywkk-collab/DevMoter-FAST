import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMultiApiStore,
  normalizeModelCapabilities,
  publicMultiApiProviders,
  reasoningCapabilityFor,
} from "../server/multi-api.mjs";

test("Office reasoning capabilities use exact provider catalog entries", () => {
  const provider = { presetId: "openai", models: [] };
  assert.equal(reasoningCapabilityFor(provider, "gpt-5").reasoning.supported, true);
  assert.equal(reasoningCapabilityFor(provider, "gpt-5").reasoning.mode, "switchable");
  assert.equal(reasoningCapabilityFor(provider, "o1").reasoning.mode, "always");
  assert.equal(reasoningCapabilityFor(provider, "gpt-4o").reasoning.supported, false);
  assert.equal(reasoningCapabilityFor(provider, "gpt-unknown-custom"), null);

  const gemini = { presetId: "gemini", models: [] };
  assert.equal(reasoningCapabilityFor(gemini, "models/gemini-2.5-flash").reasoning.supported, true);
  assert.equal(reasoningCapabilityFor(gemini, "models/gemini-2.0-flash").reasoning.supported, false);

  const anthropic = { presetId: "anthropic", models: [] };
  assert.equal(reasoningCapabilityFor(anthropic, "claude-sonnet-4-20250514").reasoning.supported, true);
  assert.equal(reasoningCapabilityFor(anthropic, "claude-3-5-haiku-latest").reasoning.supported, false);
});

test("explicit model capabilities support unknown and toggleable custom models", () => {
  const models = ["custom-reasoning", "custom-plain"];
  const capabilities = normalizeModelCapabilities({
    "custom-reasoning": {
      reasoning: {
        supported: true,
        mode: "switchable",
        effort: "medium",
        request: { enable_thinking: true },
      },
    },
    "custom-plain": { reasoning: { supported: false } },
  }, models);
  const provider = { presetId: "custom", models, modelCapabilities: capabilities };
  assert.deepEqual(reasoningCapabilityFor(provider, "custom-reasoning").reasoning, {
    supported: true,
    mode: "switchable",
    effort: "medium",
    request: { enable_thinking: true },
  });
  assert.equal(reasoningCapabilityFor(provider, "custom-plain").reasoning.supported, false);
  assert.equal(reasoningCapabilityFor(provider, "unknown"), null);
});

test("model capability metadata is validated and cannot reference absent models", () => {
  assert.throws(() => normalizeModelCapabilities({ missing: { reasoning: { supported: true } } }, ["present"]));
  assert.throws(() => normalizeModelCapabilities({ present: { reasoning: { supported: "yes" } } }, ["present"]));
  assert.throws(() => normalizeModelCapabilities({ present: { reasoning: { supported: true, effort: "max" } } }, ["present"]));
});

test("normal chat provider metadata and reasoning modes are unchanged for unknown models", () => {
  const [provider] = publicMultiApiProviders([{
    id: "custom",
    name: "Custom",
    presetId: "custom",
    protocol: "openai-compatible",
    baseUrl: "https://example.invalid/v1",
    apiKey: "key",
    models: ["unknown-chat-model"],
  }]);
  assert.deepEqual(provider.reasoningModes, ["auto"]);
  assert.equal(provider.modelCapabilities, undefined);
  assert.deepEqual(provider.models, ["unknown-chat-model"]);
});


test("Office preserves configured model capabilities across reload without exposing adapter request fields", async t => {
  const dir = await mkdtemp(join(tmpdir(), "fast-reasoning-models-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "providers.json");
  const store = createMultiApiStore({ filePath, env: {} });
  const custom = { reasoning: { supported: true, mode: "always", request: { enable_thinking: true } } };
  await store.upsert({
    id: "demo", name: "Demo", presetId: "custom", baseUrl: "https://example.invalid/v1", apiKey: "fixture",
    models: ["demo-model"], modelCapabilities: { "demo-model": custom }
  });
  const reloaded = createMultiApiStore({ filePath, env: {} });
  const [provider] = await reloaded.listResolved();
  assert.deepEqual(reasoningCapabilityFor(provider, "demo-model"), custom);
  const [visible] = publicMultiApiProviders([provider]);
  assert.deepEqual(visible.modelCapabilities, { "demo-model": { reasoning: { supported: true, mode: "always" } } });
  assert.equal(visible.apiKey, undefined);
});
