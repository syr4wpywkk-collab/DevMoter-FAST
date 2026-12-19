import test from "node:test";
import assert from "node:assert/strict";
import {
  describeBackendCapabilities,
  formatModelSelectionId,
  parseModelSelectionId,
  verifyModelSelection,
  normalizeProtocolEvent,
  redactSecrets
} from "../server/chat-protocol-contract.mjs";

test("describeBackendCapabilities returns explicit supported and unsupported flags", () => {
  const codex = describeBackendCapabilities("codex");
  assert.equal(codex.backendId, "codex");
  assert.equal(codex.capabilities.approvals, true);
  assert.equal(codex.capabilities.branching, false);
  assert.ok(codex.unsupported.includes("branching"));

  const overridden = describeBackendCapabilities("acp", { attachments: true });
  assert.equal(overridden.capabilities.attachments, true);
  assert.ok(!overridden.unsupported.includes("attachments"));

  const unknown = describeBackendCapabilities("unknown-backend");
  assert.equal(unknown.capabilities.streaming, false);
  assert.equal(unknown.unsupported.length, 8);
});

test("typed model selection IDs format and parse provider+model+reasoning", () => {
  const id = formatModelSelectionId({
    provider: "openai",
    model: "gpt-5.4",
    reasoning: "high"
  });
  assert.equal(id, "openai+gpt-5.4+high");
  assert.deepEqual(parseModelSelectionId(id), {
    provider: "openai",
    model: "gpt-5.4",
    reasoning: "high"
  });
  assert.equal(parseModelSelectionId("gpt-5.4"), null);
  assert.equal(parseModelSelectionId("openai+gpt-5.4+turbo"), null);
  assert.throws(() => formatModelSelectionId({ provider: "bad provider", model: "x" }));
});

test("verifyModelSelection rejects missing models and providers without fallback", () => {
  const catalog = [
    { provider: "openai", model: "gpt-5-mini", available: true, reasoningLevels: ["low", "medium"] },
    { provider: "openai", model: "gpt-5-pro", available: true, reasoningLevels: ["high"] },
    { provider: "anthropic", model: "claude-old", available: false }
  ];

  const ok = verifyModelSelection("openai+gpt-5-mini+low", catalog);
  assert.equal(ok.ok, true);
  assert.equal(ok.id, "openai+gpt-5-mini+low");

  const missing = verifyModelSelection("openai+gpt-5-removed+low", catalog);
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "model_not_found");
  assert.equal(missing.id, undefined);

  const unavailable = verifyModelSelection("anthropic+claude-old+default", catalog);
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, "model_not_found");

  const noProvider = verifyModelSelection("google+gemini-2.5+default", catalog);
  assert.equal(noProvider.ok, false);
  assert.equal(noProvider.code, "provider_unavailable");

  const badReasoning = verifyModelSelection("openai+gpt-5-mini+high", catalog);
  assert.equal(badReasoning.ok, false);
  assert.equal(badReasoning.code, "reasoning_unsupported");
});

test("normalizeProtocolEvent maps ACP and AG-UI events and safely rejects unknown/mismatched ones", () => {
  assert.deepEqual(
    normalizeProtocolEvent("acp", {
      method: "session/update",
      params: {
        sessionId: "s-1",
        update: { sessionUpdate: "agent_message_chunk", content: { text: "こんにちは" } }
      }
    }),
    {
      type: "message.delta",
      source: "acp",
      sessionId: "s-1",
      text: "こんにちは"
    }
  );

  assert.deepEqual(
    normalizeProtocolEvent("ag-ui", {
      type: "THINKING_TEXT_MESSAGE_CONTENT",
      messageId: "m-1",
      delta: "推論中..."
    }),
    {
      type: "reasoning.delta",
      source: "ag-ui",
      messageId: "m-1",
      text: "推論中..."
    }
  );

  const mismatch = normalizeProtocolEvent("acp", { protocolVersion: 2, method: "session/update" });
  assert.equal(mismatch.type, "protocol.version_mismatch");
  assert.equal(mismatch.safe, true);
  assert.equal(mismatch.expectedVersion, "1");
  assert.equal(mismatch.receivedVersion, "2");

  const unknown = normalizeProtocolEvent("ag-ui", { type: "FUTURE_EVENT_X" });
  assert.equal(unknown.type, "protocol.unknown_event");
  assert.equal(unknown.safe, true);
  assert.equal(unknown.eventType, "FUTURE_EVENT_X");

  const errorEvent = normalizeProtocolEvent("ag-ui", {
    type: "RUN_ERROR",
    message: "Failed with Bearer secret-token-123 and sk-1234567890abcdef"
  });
  assert.equal(errorEvent.type, "run.error");
  assert.doesNotMatch(errorEvent.message, /secret-token-123|sk-1234567890abcdef/);
  assert.match(errorEvent.message, /\[REDACTED\]/);
});

test("redactSecrets removes common token and API key patterns", () => {
  const input = "OPENAI_API_KEY=abc123 Bearer my.jwt.token sk-abcdefghijklmnop ghp_1234567890abcdef";
  const output = redactSecrets(input);
  assert.doesNotMatch(output, /abc123|my\.jwt\.token|sk-abcdefgh|ghp_1234567890/);
  assert.equal(
    output,
    "OPENAI_API_KEY=[REDACTED] Bearer [REDACTED] [REDACTED] [REDACTED]"
  );
});
