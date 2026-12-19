import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const source = fs.readFileSync(
  path.join(process.cwd(), "src/opencode.ts"),
  "utf8"
);

test("OpenCode promptInput Enter key guards against IME composition (isComposing and keyCode 229)", () => {
  const keydownMatch = source.match(
    /promptInput\.addEventListener\("keydown",\s*event\s*=>\s*\{[\s\S]*?\n  \}\);/
  );
  assert.ok(keydownMatch, "promptInput keydown listener should exist");
  const block = keydownMatch[0];

  assert.match(
    block,
    /event\.isComposing\s*\|\|\s*event\.keyCode\s*===\s*229/,
    "Enter keydown handler must ignore IME composition events (isComposing or keyCode 229)"
  );
});

test("OpenCode promptInput Enter key does not interrupt active execution", () => {
  const keydownMatch = source.match(
    /promptInput\.addEventListener\("keydown",\s*event\s*=>\s*\{[\s\S]*?\n  \}\);/
  );
  assert.ok(keydownMatch, "promptInput keydown listener should exist");
  const block = keydownMatch[0];

  assert.doesNotMatch(
    block,
    /interrupt\s*\(/,
    "Enter keydown handler must not call interrupt()"
  );
  assert.match(
    block,
    /if\s*\(\s*isExecutionActive\(executionState\)\s*\)\s*return;/,
    "Enter keydown handler must return without interrupting when execution is active"
  );
});

test("OpenCode promptForm submit only interrupts active execution when submitted via stop button", () => {
  const submitMatch = source.match(
    /promptForm\.addEventListener\("submit",\s*event\s*=>\s*\{[\s\S]*?\n  \}\);/
  );
  assert.ok(submitMatch, "promptForm submit listener should exist");
  const block = submitMatch[0];

  assert.match(
    block,
    /if\s*\(\s*isExecutionActive\(executionState\)\s*\)\s*\{\s*if\s*\(\s*event\.submitter\s*===\s*send\s*\)\s*void\s+interrupt\(\);\s*return;\s*\}/,
    "promptForm submit handler must only call interrupt() when event.submitter === send"
  );
});
