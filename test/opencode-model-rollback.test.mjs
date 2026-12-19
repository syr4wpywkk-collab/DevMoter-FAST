import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/opencode.ts", import.meta.url), "utf8");

function extractSwitchModelBlock(src) {
  const start = src.indexOf("async function switchModel(");
  assert.notEqual(start, -1, "switchModel function should exist in src/opencode.ts");
  const end = src.indexOf("\n  async function ", start + 1);
  assert.notEqual(end, -1, "switchModel function end should be found");
  return src.slice(start, end);
}

test("switchModel rolls back localStorage and selectedModel on API failure", () => {
  const block = extractSwitchModelBlock(source);

  assert.match(
    block,
    /const previousStoredModel = localStorage\.getItem\("opencode-pocket-model"\);/,
    "switchModel must snapshot previous localStorage value before optimistic write"
  );
  assert.match(
    block,
    /catch\s*\(error\)\s*\{[\s\S]*selectedModel = previous;/,
    "switchModel catch block must restore selectedModel"
  );
  assert.match(
    block,
    /if\s*\(previousStoredModel === null\)\s*\{\s*localStorage\.removeItem\("opencode-pocket-model"\);\s*\}\s*else\s*\{\s*localStorage\.setItem\("opencode-pocket-model", previousStoredModel\);\s*\}/,
    "switchModel catch block must remove or restore localStorage entry so reload does not resurrect failed model"
  );
  assert.match(
    block,
    /catch\s*\(error\)\s*\{[\s\S]*updateContextUI\(\);/,
    "switchModel catch block must refresh UI after rollback"
  );
});
