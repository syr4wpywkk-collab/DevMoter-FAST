import test from "node:test";
import assert from "node:assert/strict";
import { checkProductBoundaries, findEmbeddedBasePaths } from "../scripts/check-product-boundaries.mjs";

test("the Base implementation, gitlink, or symlink at the old root are forbidden", () => {
  assert.deepEqual(findEmbeddedBasePaths(["base", "base/src/main.ts", "base/engines/example/LICENSE"]),
    ["base", "base/src/main.ts", "base/engines/example/LICENSE"]);
});

test("FAST's Base HTTP adapter and unrelated paths remain allowed", () => {
  assert.deepEqual(findEmbeddedBasePaths(["server/auth-audit.mjs", "docs/auth-v2.md", "src/base-url.ts", "base64.mjs"]), []);
});

test("the boundary checks NUL-separated tracked Git paths in the selected checkout", () => {
  const result = checkProductBoundaries({ cwd: "/synthetic-checkout", exec(command, args, options) {
    assert.equal(command, "git");
    assert.deepEqual(args, ["ls-files", "-z"]);
    assert.equal(options.cwd, "/synthetic-checkout");
    return "server/auth-audit.mjs\0base/file with spaces\0";
  }});
  assert.deepEqual(result, ["base/file with spaces"]);
});

test("a Git enumeration error propagates and cannot be mistaken for an empty result", () => {
  assert.throws(() => checkProductBoundaries({ exec() { throw new Error("git failed"); } }), /git failed/);
});
