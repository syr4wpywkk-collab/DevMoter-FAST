import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyReasoningToTurnStart,
  normalizeCodexModels,
  reasoningChoices,
  reconcileReasoningMode
} from "../src/codex-reasoning.mjs";

const currentModelListFixture = {
  data: [
    {
      id: "gpt-5.6-sol",
      model: "gpt-5.6-sol",
      displayName: "GPT-5.6 Sol",
      isDefault: true,
      defaultReasoningEffort: "medium",
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "Faster" },
        { reasoningEffort: "medium", description: "Balanced" },
        { reasoningEffort: "high", description: "Deeper" }
      ]
    },
    {
      id: "compat-model",
      model: "compat-model",
      displayName: "Compatibility Model"
    }
  ]
};

test("Codex model/list reasoning metadata normalizes into advertised choices", () => {
  const models = normalizeCodexModels(currentModelListFixture);
  assert.equal(models.length, 2);
  const sol = models[0];
  assert.equal(sol.defaultReasoningEffort, "medium");
  assert.deepEqual(
    reasoningChoices(sol).map(item => item.value),
    ["auto", "low", "medium", "high"]
  );
});

test("unsupported saved reasoning resets to Auto while supported values survive", () => {
  const [sol] = normalizeCodexModels(currentModelListFixture);
  assert.equal(reconcileReasoningMode("high", sol), "high");
  assert.equal(reconcileReasoningMode("xhigh", sol), "auto");
});

test("selected reasoning effort reaches turn/start params and Auto omits it", () => {
  const base = { threadId: "thread-1", input: [{ type: "text", text: "hi" }] };
  assert.deepEqual(
    applyReasoningToTurnStart(base, "high"),
    { ...base, effort: "high" }
  );
  assert.deepEqual(
    applyReasoningToTurnStart({ ...base, effort: "high" }, "auto"),
    base
  );
});

test("missing reasoning metadata falls back to Auto-only without rejecting saved mode", () => {
  const models = normalizeCodexModels({ models: [{ id: "legacy", model: "legacy" }] });
  assert.deepEqual(reasoningChoices(models[0]).map(item => item.value), ["auto"]);
  assert.equal(reconcileReasoningMode("medium", models[0]), "medium");
});

test("invalid model/list payload is rejected before replacing a valid catalog", () => {
  assert.throws(() => normalizeCodexModels({ data: null }), /invalid model catalog/);
  assert.throws(() => normalizeCodexModels({ data: [null, { id: "" }] }), /invalid model catalog/);
  assert.deepEqual(normalizeCodexModels({ data: [] }), []);
});

test("xhigh and custom upstream reasoning efforts are exposed dynamically only when supported", () => {
  const [withXhigh, withoutXhigh] = normalizeCodexModels({
    data: [
      {
        id: "gpt-xhigh",
        model: "gpt-xhigh",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Faster" },
          { reasoningEffort: "medium", description: "Balanced" },
          { reasoningEffort: "high", description: "Deeper" },
          { reasoningEffort: "xhigh", description: "Extra High" },
          { reasoningEffort: "max", description: "Maximum" }
        ]
      },
      {
        id: "gpt-standard",
        model: "gpt-standard",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [
          { reasoningEffort: "low", description: "Faster" },
          { reasoningEffort: "medium", description: "Balanced" }
        ]
      }
    ]
  });

  assert.deepEqual(
    reasoningChoices(withXhigh).map(item => item.value),
    ["auto", "low", "medium", "high", "xhigh", "max"]
  );
  assert.equal(reconcileReasoningMode("xhigh", withXhigh), "xhigh");
  assert.equal(reconcileReasoningMode("max", withXhigh), "max");

  assert.deepEqual(
    reasoningChoices(withoutXhigh).map(item => item.value),
    ["auto", "low", "medium"]
  );
  assert.equal(reconcileReasoningMode("xhigh", withoutXhigh), "auto");
  assert.equal(reconcileReasoningMode("max", withoutXhigh), "auto");
});

test("codex.ts reconciles displayed reasoningMode and applies it to turn/start", () => {
  const source = readFileSync(new URL("../src/codex.ts", import.meta.url), "utf8");
  assert.match(source, /reconcileReasoningMode\(reasoningMode,\s*model\)/);
  assert.match(source, /params\s*=\s*applyReasoningToTurnStart\(params,\s*reasoningMode\)/);
  assert.match(source, /rpc<[^>]*>\(\s*"turn\/start",\s*params,/);
});

test("switching between models reconciles saved reasoning effort to the target model", () => {
  const [narrow, wide] = normalizeCodexModels({
    data: [
      {
        id: "model-narrow",
        model: "model-narrow",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: [
          { reasoningEffort: "low" },
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" }
        ]
      },
      {
        id: "model-wide",
        model: "model-wide",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: [
          { reasoningEffort: "medium" },
          { reasoningEffort: "high" },
          { reasoningEffort: "xhigh" }
        ]
      }
    ]
  });

  // Saved xhigh survives on wide model, resets to auto when switching to narrow model.
  assert.equal(reconcileReasoningMode("xhigh", wide), "xhigh");
  assert.equal(reconcileReasoningMode("xhigh", narrow), "auto");
  // Saved low survives on narrow model, resets to auto when switching to wide model.
  assert.equal(reconcileReasoningMode("low", narrow), "low");
  assert.equal(reconcileReasoningMode("low", wide), "auto");
  // Each model retains its own defaultReasoningEffort for the auto option.
  assert.equal(reasoningChoices(narrow)[0].description, "default:medium");
  assert.equal(reasoningChoices(wide)[0].description, "default:high");
});
