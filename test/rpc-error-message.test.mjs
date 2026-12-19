import assert from "node:assert/strict";
import test from "node:test";
import { rpcErrorMessage } from "../server/error-message.mjs";

test("rpcErrorMessage preserves safe diagnostic text", () => {
  const err = new Error("synthetic Codex failure");
  assert.equal(rpcErrorMessage(err), "synthetic Codex failure");
});

test("rpcErrorMessage returns fallback for non-Error values", () => {
  assert.equal(rpcErrorMessage("raw string with /home/alice/.env"), "RPC request failed");
  assert.equal(rpcErrorMessage({ stack: "at foo (/home/alice/a.js:1)" }), "RPC request failed");
});

test("rpcErrorMessage strips stack trace lines", () => {
  const err = new Error("Upstream failed\n    at codex (/home/alice/app/server.mjs:100:5)");
  assert.equal(rpcErrorMessage(err), "Upstream failed");
});

test("rpcErrorMessage redacts known secrets and token patterns", () => {
  const err = new Error("Auth failed: Authorization: Bearer supersecret123 sk-proj-abcd1234567890 my-token-xyz");
  const out = rpcErrorMessage(err, { secrets: ["my-token-xyz"] });
  assert.doesNotMatch(out, /supersecret123/);
  assert.doesNotMatch(out, /sk-proj-abcd1234567890/);
  assert.doesNotMatch(out, /my-token-xyz/);
  assert.match(out, /\[REDACTED\]/);
});

test("rpcErrorMessage masks homeDir and absolute local paths", () => {
  const err = new Error("Cannot read /home/alice/work/repo/.env or /etc/shadow or C:\\Users\\alice\\secret.txt");
  const out = rpcErrorMessage(err, { homeDir: "/home/alice" });
  assert.doesNotMatch(out, /\/home\/alice/);
  assert.doesNotMatch(out, /\/etc\/shadow/);
  assert.doesNotMatch(out, /C:\\Users\\alice/);
  assert.match(out, /<home>/);
  assert.match(out, /<path>/);
});

test("rpcErrorMessage truncates overly long messages", () => {
  const err = new Error("x".repeat(600));
  const out = rpcErrorMessage(err);
  assert.ok(out.length <= 401);
  assert.ok(out.endsWith("…"));
});
