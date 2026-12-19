import test from "node:test";
import assert from "node:assert/strict";
import {
  ACP_ERROR_CODES,
  ACP_PROTOCOL_VERSION,
  AntigravityAcpError,
  assertAntigravityAcpEnabled,
  buildInitializeRequest,
  buildSessionCancelNotification,
  buildSessionNewRequest,
  buildSessionPromptRequest,
  createAntigravityAcpClient,
  getAntigravityAcpStatus,
  normalizeAcpError,
  parseAcpMessage,
  validateInitializeResult
} from "../server/antigravity-acp-client.mjs";

function createMockTransport(handler) {
  let listener = null;
  const sent = [];
  return {
    sent,
    onMessage(fn) {
      listener = fn;
    },
    emit(msg) {
      if (listener) listener(msg);
    },
    async send(msg) {
      sent.push(msg);
      if (handler) await handler(msg, reply => listener?.(reply));
    },
    async close() {}
  };
}

test("ACP client is explicitly disabled by default and requires both official confirmation and policy approval", async () => {
  assert.deepEqual(getAntigravityAcpStatus(), {
    supported: false,
    enabled: false,
    protocolVersion: ACP_PROTOCOL_VERSION,
    reason: "official_acp_unverified"
  });
  assert.deepEqual(getAntigravityAcpStatus({ officialSupportConfirmed: true }), {
    supported: true,
    enabled: false,
    protocolVersion: ACP_PROTOCOL_VERSION,
    reason: "policy_not_approved"
  });
  assert.throws(
    () => assertAntigravityAcpEnabled(),
    err => err instanceof AntigravityAcpError && err.code === "acp_disabled" && err.status === 501
  );

  const client = createAntigravityAcpClient();
  assert.equal(client.status().enabled, false);
  await assert.rejects(
    () => client.initialize(),
    err => err instanceof AntigravityAcpError && err.code === "acp_disabled" && err.status === 501
  );
});

test("initialize, session/new, session/prompt, session/update events, and session/cancel follow the ACP JSON-RPC contract", async () => {
  const transport = createMockTransport((msg, emit) => {
    if (msg.method === "initialize") {
      emit({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: ACP_PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
          authMethods: [{ id: "oauth", name: "OAuth" }]
        }
      });
    } else if (msg.method === "session/new") {
      emit({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: "sess-001" }
      });
    } else if (msg.method === "session/prompt") {
      emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-001",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello " }
          }
        }
      });
      emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-001",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-1",
            title: "run_command",
            status: "pending"
          }
        }
      });
      emit({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-001",
          update: {
            sessionUpdate: "plan",
            entries: [{ content: "step 1", status: "in_progress" }]
          }
        }
      });
      emit({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn" }
      });
    }
  });

  const client = createAntigravityAcpClient({
    officialSupportConfirmed: true,
    policyApproved: true,
    transport
  });

  const init = await client.initialize();
  assert.equal(init.protocolVersion, ACP_PROTOCOL_VERSION);
  assert.deepEqual(init.agentCapabilities, { loadSession: true });

  const session = await client.newSession({ cwd: "/work/repo" });
  assert.equal(session.sessionId, "sess-001");

  const events = [];
  const result = await client.prompt({
    sessionId: session.sessionId,
    prompt: "Say hello",
    onEvent: event => events.push(event)
  });

  assert.deepEqual(result, { stopReason: "end_turn" });
  assert.deepEqual(events, [
    { type: "delta", sessionId: "sess-001", text: "Hello " },
    { type: "tool", sessionId: "sess-001", toolCallId: "tc-1", name: "run_command", status: "pending" },
    { type: "plan", sessionId: "sess-001", entries: [{ content: "step 1", status: "in_progress" }] }
  ]);

  await client.cancel({ sessionId: session.sessionId });
  assert.deepEqual(transport.sent.at(-1), buildSessionCancelNotification({ sessionId: "sess-001" }));
  assert.deepEqual(transport.sent[0], buildInitializeRequest(1));
  assert.deepEqual(transport.sent[1], buildSessionNewRequest(2, { cwd: "/work/repo" }));
  assert.deepEqual(transport.sent[2], buildSessionPromptRequest(3, { sessionId: "sess-001", prompt: "Say hello" }));
});

test("protocol version mismatch and JSON-RPC errors are normalized cleanly", () => {
  assert.throws(
    () => validateInitializeResult({ protocolVersion: 999 }),
    err => err instanceof AntigravityAcpError && err.code === "acp_version_mismatch" && err.status === 501
  );

  assert.equal(normalizeAcpError({ code: ACP_ERROR_CODES.AUTH_REQUIRED, message: "auth needed" }).code, "acp_auth_required");
  assert.equal(normalizeAcpError({ code: ACP_ERROR_CODES.AUTH_REQUIRED, message: "auth needed" }).status, 401);
  assert.equal(normalizeAcpError({ code: ACP_ERROR_CODES.METHOD_NOT_FOUND, message: "missing" }).status, 501);
  assert.equal(normalizeAcpError({ code: ACP_ERROR_CODES.INVALID_PARAMS, message: "bad" }).status, 400);
  assert.equal(normalizeAcpError({ code: ACP_ERROR_CODES.RESOURCE_NOT_FOUND, message: "nope" }).status, 404);

  const malformed = parseAcpMessage("{not json");
  assert.equal(malformed.kind, "invalid");
  assert.equal(malformed.error.code, "acp_parse_error");

  const rpcErr = parseAcpMessage(JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    error: { code: ACP_ERROR_CODES.AUTH_REQUIRED, message: "Sign in required" }
  }));
  assert.equal(rpcErr.kind, "error");
  assert.equal(rpcErr.id, 7);
  assert.equal(rpcErr.error.code, "acp_auth_required");
});

test("calling session methods before initialize is rejected and close aborts pending requests", async () => {
  const transport = createMockTransport();
  const client = createAntigravityAcpClient({
    officialSupportConfirmed: true,
    policyApproved: true,
    transport
  });

  await assert.rejects(
    () => client.newSession({ cwd: "/work/repo" }),
    err => err instanceof AntigravityAcpError && err.code === "acp_not_initialized" && err.status === 409
  );

  const pendingInit = client.initialize();
  await client.close();
  await assert.rejects(
    () => pendingInit,
    err => err instanceof AntigravityAcpError && err.code === "acp_closed" && err.status === 499
  );
});
