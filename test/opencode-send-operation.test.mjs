import assert from "node:assert/strict";
import test from "node:test";
import { createPendingSendOperation, fingerprintSendPayload } from "../src/opencode-send-operation.mjs";

function makeSequentialIds() {
  let n = 0;
  return () => `op-${++n}`;
}

test("retains the same operationId when retrying an identical logical send", () => {
  const pending = createPendingSendOperation(makeSequentialIds());
  const payload = { sessionId: "ses-1", text: "hello", agent: "build", model: "model-a" };

  const first = pending.resolve(payload);
  const retry = pending.resolve({ ...payload });

  assert.equal(first, "op-1");
  assert.equal(retry, "op-1");
  assert.deepEqual(pending.current(), {
    fingerprint: fingerprintSendPayload(payload),
    operationId: "op-1"
  });
});

test("allocates a new operationId after clear() succeeds", () => {
  const pending = createPendingSendOperation(makeSequentialIds());
  const payload = { sessionId: "ses-1", text: "hello", agent: "build", model: "model-a" };

  const first = pending.resolve(payload);
  pending.clear();
  assert.equal(pending.current(), null);

  const next = pending.resolve(payload);
  assert.equal(first, "op-1");
  assert.equal(next, "op-2");
});

test("allocates a new operationId when session, text, agent, or model changes", () => {
  const pending = createPendingSendOperation(makeSequentialIds());
  const base = { sessionId: "ses-1", text: "hello", agent: "build", model: "model-a" };

  assert.equal(pending.resolve(base), "op-1");
  assert.equal(pending.resolve({ ...base, sessionId: "ses-2" }), "op-2");
  assert.equal(pending.resolve({ ...base, sessionId: "ses-2", text: "hello world" }), "op-3");
  assert.equal(pending.resolve({ ...base, sessionId: "ses-2", text: "hello world", agent: "plan" }), "op-4");
  assert.equal(pending.resolve({ ...base, sessionId: "ses-2", text: "hello world", agent: "plan", model: "model-b" }), "op-5");
});

test("current() returns a copy so external mutation cannot corrupt stored state", () => {
  const pending = createPendingSendOperation(makeSequentialIds());
  const payload = { sessionId: "ses-1", text: "hello", agent: "build", model: "" };

  pending.resolve(payload);
  const snapshot = pending.current();
  snapshot.operationId = "mutated";

  assert.equal(pending.resolve(payload), "op-1");
});
