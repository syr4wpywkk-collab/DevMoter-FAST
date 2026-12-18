import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { claimSend, parseSendRequest, prepareDelegatedSend } from "../server/home-chat-send.mjs";
import { createDefenseGate } from "../server/security-agent-gate.mjs";

const input = { version: 1, backend: "codex", action: "send-message", threadId: "thread-1", requestId: "request-1", text: "hello", ticket: "dsachat_" + "a".repeat(64) };
const digest = createHash("sha256").update(input.text).digest("hex");

test("only validated text and exact action enter the existing RPC handler", async () => {
  const calls = [];
  const prepared = await prepareDelegatedSend(input, {
    authorize: async (request, actualDigest) => { calls.push("authorize"); assert.equal(actualDigest, digest); assert.equal(request.ticket, input.ticket); return "owner"; },
    checkExecution: async () => { calls.push("policy"); },
    claim: async (...args) => { calls.push("claim"); assert.deepEqual(args, ["owner", "thread-1", "request-1"]); return true; }
  });
  assert.deepEqual(calls, ["authorize", "policy", "claim"]);
  assert.deepEqual(prepared.payload, { method: "turn/start", params: { threadId: "thread-1", clientUserMessageId: "request-1", input: [{ type: "text", text: "hello" }] } });
  assert.equal(parseSendRequest({ ...input, sandbox: "none" }), null);
  assert.equal(parseSendRequest({ ...input, text: "あ".repeat(6000) }), null);
  assert.equal(parseSendRequest({ ...input, requestId: "../bad" }), null);
});

test("denied tickets and blocked execution never claim or dispatch", async () => {
  const never = async () => { throw new Error("must not be reached"); };
  const denied = await prepareDelegatedSend(input, { authorize: async () => null, checkExecution: never, claim: never });
  assert.equal(denied.status, 403);
  const blocked = await prepareDelegatedSend(input, { authorize: async () => "owner", checkExecution: async () => { throw new Error("blocked"); }, claim: never });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.payload, undefined);
  const duplicate = await prepareDelegatedSend(input, { authorize: async () => "owner", checkExecution: async () => {}, claim: async () => false });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.payload, undefined);
});

test("filesystem ledger survives new callers and concurrent duplicate attempts", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-claims-"));
  try {
    const dir = join(root, "claims");
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => claimSend(dir, "owner", "thread-1", "request-1")));
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.equal(await claimSend(dir, "owner", "thread-1", "request-1"), false);
    assert.equal(await claimSend(dir, "owner", "thread-2", "request-1"), true);
    assert.equal(await claimSend(dir, "different-owner", "thread-1", "request-1"), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("FAST sends only the action digest and its own service token to Security Agent", async () => {
  const token = "dsasvc_" + "b".repeat(64);
  const gate = createDefenseGate({ url: "http://127.0.0.1:8795", token, fetchImpl: async (url, options) => {
    assert.equal(url.pathname, "/v1/auth/chat-delegation/redeem");
    assert.equal(options.headers.authorization, "Bearer " + token);
    assert.deepEqual(JSON.parse(options.body), { version: 1, backend: "codex", action: "send-message", threadId: input.threadId, requestId: input.requestId, textDigest: digest, ticket: input.ticket });
    return new Response(JSON.stringify({ allowed: true, owner: "owner" }));
  } });
  assert.equal(await gate.redeemChatSend(input.ticket, input.threadId, input.requestId, digest), "owner");
  assert.equal(await gate.redeemChatSend(input.ticket, input.threadId, input.requestId, "invalid"), null);
});
