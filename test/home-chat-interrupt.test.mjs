import test from "node:test";
import assert from "node:assert/strict";
import { interruptDelegatedTurn, parseInterrupt } from "../server/home-chat-interrupt.mjs";

const input = { version: 1, backend: "codex", action: "interrupt-turn", threadId: "thread-1", turnId: "turn-1", ticket: "dsachat_" + "a".repeat(64) };
const thread = (id = "thread-1", turn = "turn-1", status = "inProgress") => ({ thread: { id, turns: [{ id: turn, status }] } });

test("interrupt dispatches only for the exact authorized active turn", async () => {
  const calls = [];
  const deps = { authorize: async () => true, readThread: async () => thread(), interrupt: async (...args) => { calls.push(args); } };
  assert.equal((await interruptDelegatedTurn(input, { ...deps, authorize: async () => false })).status, 403);
  assert.equal((await interruptDelegatedTurn(input, { ...deps, readThread: async () => thread("other") })).status, 503);
  assert.equal((await interruptDelegatedTurn(input, { ...deps, readThread: async () => thread("thread-1", "turn-2") })).status, 409);
  assert.equal((await interruptDelegatedTurn(input, { ...deps, readThread: async () => thread("thread-1", "turn-1", "completed") })).status, 409);
  assert.equal(calls.length, 0);
  assert.deepEqual((await interruptDelegatedTurn(input, deps)).body, { version: 1, backend: "codex", threadId: "thread-1", turnId: "turn-1", accepted: true });
  assert.deepEqual(calls, [["thread-1", "turn-1"]]);
});
test("rejects arbitrary methods and treats interrupted transport as unknown", async () => {
  assert.equal(parseInterrupt({ ...input, method: "turn/start" }), null);
  assert.equal(parseInterrupt({ ...input, turnId: "../other" }), null);
  let calls = 0;
  const reply = await interruptDelegatedTurn(input, { authorize: async () => true, readThread: async () => thread(), interrupt: async () => { calls++; throw new Error("lost response"); } });
  assert.equal(reply.body.outcome, "unknown");
  assert.equal(calls, 1);
});
