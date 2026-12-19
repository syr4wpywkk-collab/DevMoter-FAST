import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fetchAllCodexModels, modelSupportsImageInput, normalizeCodexModels, validateSavedCodexModel } from "../src/codex-reasoning.mjs";

test("Codex malformed model catalogs fail before assignment and retain the prior list", async () => {
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  const start = source.indexOf("async function loadModelCatalog()");
  const end = source.indexOf("async function applyModelSelection", start);
  const loader = source.slice(start, end);
  assert.ok(loader.indexOf("fetchAllCodexModels(") < loader.indexOf("modelCatalog = normalizedModels"));
  assert.throws(() => normalizeCodexModels({ data: "corrupt" }), /invalid model catalog/);
  assert.throws(() => normalizeCodexModels({ models: [null] }), /invalid model catalog/);
});

test("Codex model picker loads every model/list page, including hidden models (missing-model regression)", async () => {
  const pages = {
    "": { data: [{ id: "gpt-5", model: "gpt-5", isDefault: true }, { id: "gpt-5-mini", model: "gpt-5-mini" }], nextCursor: "p2" },
    p2: { data: [{ id: "gpt-5-codex", model: "gpt-5-codex", hidden: true }, { id: "gpt-5", model: "gpt-5" }], nextCursor: "p3" },
    p3: { data: [{ id: "o4-mini", model: "o4-mini" }], nextCursor: null }
  };
  const calls = [];
  const models = await fetchAllCodexModels(async params => { calls.push(params); return pages[params.cursor || ""]; });
  assert.deepEqual(models.map(model => model.model), ["gpt-5", "gpt-5-mini", "gpt-5-codex", "o4-mini"], "later pages and hidden models are kept, duplicates dropped");
  assert.deepEqual(calls.map(call => call.cursor ?? null), [null, "p2", "p3"]);
  assert.ok(calls.every(call => call.includeHidden === true));
  // The old loader asked for one page and the picker then dropped hidden rows.
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /for \(const model of models\.filter\(model => !model\.hidden\)\)/);
  assert.doesNotMatch(source, /rpc<Json>\("model\/list", \{ limit: 100 \}\)/);
  // Codex's picker-listed models come first; hidden ones follow under a quiet group label.
  assert.match(source, /models\.filter\(model => !model\.hidden\), \.\.\.models\.filter\(model => model\.hidden\)/);
});

test("model/list pagination stops on a repeated cursor and still rejects corrupt pages", async () => {
  let count = 0;
  const models = await fetchAllCodexModels(async () => { count += 1; return { data: [{ id: "m" + count, model: "m" + count }], nextCursor: "same" }; });
  assert.equal(count, 2);
  assert.equal(models.length, 2);
  await assert.rejects(fetchAllCodexModels(async () => ({ data: "corrupt" })), /invalid model catalog/);
});

test("validateSavedCodexModel detects unavailable saved models and migrates matching ids", () => {
  const catalog = [
    { id: "legacy-id", model: "gpt-5-codex" },
    { id: "gpt-5", model: "gpt-5" }
  ];
  assert.deepEqual(validateSavedCodexModel("", catalog), { available: true, model: "", migrated: false });
  assert.deepEqual(validateSavedCodexModel("gpt-5", []), { available: true, model: "gpt-5", migrated: false });
  assert.deepEqual(validateSavedCodexModel("gpt-5", catalog), { available: true, model: "gpt-5", migrated: false });
  assert.deepEqual(validateSavedCodexModel("legacy-id", catalog), { available: true, model: "gpt-5-codex", migrated: true });
  assert.deepEqual(validateSavedCodexModel("removed-model", catalog), { available: false, model: "removed-model", migrated: false });
});

test("Codex revalidates saved model on catalog refresh and blocks send when unavailable", async () => {
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  const loadStart = source.indexOf("async function loadModelCatalog()");
  const loadEnd = source.indexOf("async function applyModelSelection", loadStart);
  const loader = source.slice(loadStart, loadEnd);
  assert.match(loader, /validateSavedCodexModel\(selectedModel, modelCatalog\)/);
  assert.match(loader, /unavailableSavedModel = selectedModel/);
  assert.match(loader, /showToast\(/);

  const sendStart = source.indexOf("async function sendMessageUnlocked()");
  const sendEnd = source.indexOf("let contextText = \"\";", sendStart);
  const sendGuard = source.slice(sendStart, sendEnd);
  assert.match(sendGuard, /if \(unavailableSavedModel && unavailableSavedModel === selectedModel\)/);
  assert.match(sendGuard, /return;/);
});

test("normalizeCodexModels preserves inputModalities and modelSupportsImageInput classifies support", async () => {
  const models = normalizeCodexModels({
    data: [
      { id: "vision", model: "vision", inputModalities: ["Text", "IMAGE", ""] },
      { id: "text-only", model: "text-only", inputModalities: ["text"] },
      { id: "empty-modalities", model: "empty-modalities", inputModalities: [] },
      { id: "unknown-cli", model: "unknown-cli" }
    ]
  });
  assert.deepEqual(models[0].inputModalities, ["text", "image"]);
  assert.equal(modelSupportsImageInput(models[0]), "supported");
  assert.deepEqual(models[1].inputModalities, ["text"]);
  assert.equal(modelSupportsImageInput(models[1]), "unsupported");
  assert.deepEqual(models[2].inputModalities, []);
  assert.equal(modelSupportsImageInput(models[2]), "unsupported");
  assert.equal("inputModalities" in models[3], false);
  assert.equal(modelSupportsImageInput(models[3]), "unknown");
  assert.equal(modelSupportsImageInput(null), "unknown");
});

test("Codex send flow blocks images for models explicitly lacking image modality without switching models", async () => {
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  const guardIndex = source.indexOf('modelSupportsImageInput(currentModel) === "unsupported"');
  const turnStartIndex = source.indexOf('"turn/start"', guardIndex);
  assert.ok(guardIndex > 0, "pre-send image capability guard should exist");
  assert.ok(turnStartIndex > guardIndex, "guard must run before turn/start");
  const guardBlock = source.slice(guardIndex, turnStartIndex);
  assert.match(guardBlock, /\breturn;/);
  assert.doesNotMatch(guardBlock, /\bselectedModel\s*=/);
});

test("model/list pagination stops on multi-step cursor cycles and enforces the page cap", async () => {
  const cyclePages = {
    "": { data: [{ id: "m1", model: "m1" }], nextCursor: "c1" },
    c1: { data: [{ id: "m2", model: "m2" }], nextCursor: "c2" },
    c2: { data: [{ id: "m3", model: "m3" }], nextCursor: "c1" }
  };
  let cycleCalls = 0;
  const cycleModels = await fetchAllCodexModels(async params => {
    cycleCalls += 1;
    return cyclePages[params.cursor || ""];
  });
  assert.equal(cycleCalls, 3);
  assert.deepEqual(cycleModels.map(model => model.model), ["m1", "m2", "m3"]);

  let capCalls = 0;
  const capModels = await fetchAllCodexModels(async () => {
    capCalls += 1;
    return { data: [{ id: `cap-${capCalls}`, model: `cap-${capCalls}` }], nextCursor: `cursor-${capCalls}` };
  });
  assert.equal(capCalls, 20);
  assert.equal(capModels.length, 20);
});

test("Codex Default model selection clears explicit pin instead of locking current default model", async () => {
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  const start = source.indexOf("if (defaultModel) {");
  const end = source.indexOf("list.appendChild(auto);", start);
  const block = source.slice(start, end);
  assert.match(block, /!selectedModel \? "selected" : ""/);
  assert.doesNotMatch(block, /selectedModel === defaultModel\.model/);
  assert.match(block, /applyModelSelection\(\s*"",\s*t\("codex\.models\.defaultTitle"\)/);
  assert.doesNotMatch(block, /applyModelSelection\(\s*defaultModel\.model/);
});

test("hidden models preserve their flag and are explicitly separated in the picker", async () => {
  const normalized = normalizeCodexModels({
    data: [
      { id: "visible", model: "visible" },
      { id: "hidden-one", model: "hidden-one", hidden: true }
    ]
  });
  assert.equal(normalized[0].hidden, false);
  assert.equal(normalized[1].hidden, true);
  const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
  assert.match(source, /group\.className = "cx-model-group";\s*group\.textContent = t\("codex\.models\.otherGroup"\);/);
  assert.match(source, /if \(model\.hidden\) option\.dataset\.modelHidden = "true";/);
});
