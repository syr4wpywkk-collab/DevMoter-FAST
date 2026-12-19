import assert from "node:assert/strict";
import test from "node:test";
import { validateDevinRpcRequest } from "../../server/security-helpers.mjs";

test("rejects disallowed Devin RPC methods", () => {
  assert.deepEqual(validateDevinRpcRequest("session/delete", {}), {
    ok: false,
    error: "Devin RPC method is not allowed"
  });
  assert.deepEqual(validateDevinRpcRequest("", {}), {
    ok: false,
    error: "Devin RPC method is not allowed"
  });
  assert.deepEqual(validateDevinRpcRequest(null, {}), {
    ok: false,
    error: "Devin RPC method is not allowed"
  });
});

test("rejects non-object Devin RPC params", () => {
  for (const bad of [null, [], "str", 123]) {
    assert.deepEqual(validateDevinRpcRequest("session/list", bad), {
      ok: false,
      error: "Devin RPC params must be an object"
    });
  }
});

test("allows session/new and session/list without sessionId", () => {
  assert.deepEqual(validateDevinRpcRequest("session/new", {}), { ok: true });
  assert.deepEqual(validateDevinRpcRequest("session/list", {}), { ok: true });
});

test("requires a valid sessionId for session-scoped Devin RPC methods", () => {
  for (const method of ["session/prompt", "session/load", "session/set_config_option"]) {
    assert.equal(validateDevinRpcRequest(method, {}).ok, false, `${method} missing sessionId`);
    assert.equal(validateDevinRpcRequest(method, { sessionId: "" }).ok, false, `${method} empty sessionId`);
    assert.equal(validateDevinRpcRequest(method, { sessionId: "   " }).ok, false, `${method} whitespace sessionId`);
    assert.equal(validateDevinRpcRequest(method, { sessionId: 42 }).ok, false, `${method} non-string sessionId`);
    assert.equal(validateDevinRpcRequest(method, { sessionId: "sess\n1" }).ok, false, `${method} control char`);
    assert.equal(validateDevinRpcRequest(method, { sessionId: "a".repeat(257) }).ok, false, `${method} oversized`);
    assert.deepEqual(validateDevinRpcRequest(method, { sessionId: "sess_abc-123" }), { ok: true });
  }
});
