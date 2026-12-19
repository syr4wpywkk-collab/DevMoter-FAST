// Antigravity official ACP (Agent Client Protocol) client adapter.
//
// Per AG-03 constraints, this adapter is explicitly disabled by default until
// official Antigravity ACP support and policy/terms compliance are confirmed.
// It only speaks the standard ACP JSON-RPC 2.0 contract over an injected
// transport and never modifies or wraps an unofficial runtime.

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_DEFAULT_CLIENT_INFO = Object.freeze({
  name: "devmoter-fast",
  version: "0.1.0"
});

export const ACP_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  AUTH_REQUIRED: -32000,
  RESOURCE_NOT_FOUND: -32002
});

export class AntigravityAcpError extends Error {
  constructor(message, status = 500, code = "acp_error", rpcCode = null) {
    super(message);
    this.name = "AntigravityAcpError";
    this.status = status;
    this.code = code;
    this.rpcCode = rpcCode;
  }
}

export function getAntigravityAcpStatus({
  officialSupportConfirmed = false,
  policyApproved = false
} = {}) {
  const supported = Boolean(officialSupportConfirmed);
  const enabled = supported && Boolean(policyApproved);
  let reason = null;
  if (!supported) reason = "official_acp_unverified";
  else if (!policyApproved) reason = "policy_not_approved";
  return {
    supported,
    enabled,
    protocolVersion: ACP_PROTOCOL_VERSION,
    reason
  };
}

export function assertAntigravityAcpEnabled(options = {}) {
  const status = getAntigravityAcpStatus(options);
  if (!status.enabled) {
    const message = status.reason === "official_acp_unverified"
      ? "Antigravity ACP client is disabled: official ACP support is not confirmed."
      : "Antigravity ACP client is disabled: policy/terms approval is pending.";
    throw new AntigravityAcpError(message, 501, "acp_disabled");
  }
  return status;
}

export function normalizeAcpError(err) {
  if (err instanceof AntigravityAcpError) return err;
  const rpcCode = typeof err?.code === "number" ? err.code : null;
  const message = String(err?.message || "ACP request failed").slice(0, 400);
  if (rpcCode === ACP_ERROR_CODES.AUTH_REQUIRED) {
    return new AntigravityAcpError(message, 401, "acp_auth_required", rpcCode);
  }
  if (rpcCode === ACP_ERROR_CODES.RESOURCE_NOT_FOUND) {
    return new AntigravityAcpError(message, 404, "acp_not_found", rpcCode);
  }
  if (rpcCode === ACP_ERROR_CODES.METHOD_NOT_FOUND) {
    return new AntigravityAcpError(message, 501, "acp_method_not_found", rpcCode);
  }
  if (rpcCode === ACP_ERROR_CODES.INVALID_PARAMS || rpcCode === ACP_ERROR_CODES.INVALID_REQUEST) {
    return new AntigravityAcpError(message, 400, "acp_invalid_request", rpcCode);
  }
  if (rpcCode === ACP_ERROR_CODES.PARSE_ERROR) {
    return new AntigravityAcpError(message, 400, "acp_parse_error", rpcCode);
  }
  return new AntigravityAcpError(message, 502, "acp_error", rpcCode);
}

export function buildInitializeRequest(id, {
  clientInfo = ACP_DEFAULT_CLIENT_INFO,
  clientCapabilities = {}
} = {}) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities,
      clientInfo
    }
  };
}

export function validateInitializeResult(result) {
  if (!result || typeof result !== "object") {
    throw new AntigravityAcpError("Invalid ACP initialize response", 502, "acp_invalid_response");
  }
  if (typeof result.protocolVersion !== "number" || result.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new AntigravityAcpError(
      `Unsupported ACP protocolVersion: ${String(result.protocolVersion)}`,
      501,
      "acp_version_mismatch"
    );
  }
  const agentCapabilities = result.agentCapabilities && typeof result.agentCapabilities === "object"
    ? result.agentCapabilities
    : {};
  return {
    protocolVersion: result.protocolVersion,
    agentCapabilities,
    authMethods: Array.isArray(result.authMethods) ? result.authMethods : []
  };
}

export function buildSessionNewRequest(id, { cwd, mcpServers = [] } = {}) {
  if (!cwd || typeof cwd !== "string") {
    throw new AntigravityAcpError("ACP session/new requires cwd", 400, "acp_invalid_request");
  }
  return {
    jsonrpc: "2.0",
    id,
    method: "session/new",
    params: { cwd, mcpServers }
  };
}

export function buildSessionPromptRequest(id, { sessionId, prompt } = {}) {
  if (!sessionId || typeof sessionId !== "string") {
    throw new AntigravityAcpError("ACP session/prompt requires sessionId", 400, "acp_invalid_request");
  }
  const blocks = Array.isArray(prompt)
    ? prompt
    : [{ type: "text", text: String(prompt || "") }];
  return {
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { sessionId, prompt: blocks }
  };
}

export function buildSessionCancelNotification({ sessionId } = {}) {
  if (!sessionId || typeof sessionId !== "string") {
    throw new AntigravityAcpError("ACP session/cancel requires sessionId", 400, "acp_invalid_request");
  }
  return {
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId }
  };
}

export function normalizeSessionUpdate(params) {
  if (!params || typeof params !== "object") return null;
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : null;
  const update = params.update;
  if (!update || typeof update !== "object") return null;

  if (update.sessionUpdate === "agent_message_chunk") {
    const text = typeof update.content?.text === "string" ? update.content.text : "";
    return text ? { type: "delta", sessionId, text } : null;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    return {
      type: "tool",
      sessionId,
      toolCallId: update.toolCallId || null,
      name: String(update.title || update.name || "tool").slice(0, 120),
      status: update.status || null
    };
  }
  if (update.sessionUpdate === "plan") {
    return {
      type: "plan",
      sessionId,
      entries: Array.isArray(update.entries) ? update.entries : []
    };
  }
  return { type: "status", sessionId, sessionUpdate: String(update.sessionUpdate || "unknown") };
}

export function parseAcpMessage(raw) {
  let message = raw;
  if (typeof raw === "string") {
    try {
      message = JSON.parse(raw.trim());
    } catch {
      return { kind: "invalid", error: new AntigravityAcpError("Malformed JSON-RPC message", 400, "acp_parse_error", ACP_ERROR_CODES.PARSE_ERROR) };
    }
  }
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
    return { kind: "invalid", error: new AntigravityAcpError("Invalid JSON-RPC 2.0 envelope", 400, "acp_invalid_request", ACP_ERROR_CODES.INVALID_REQUEST) };
  }
  if (Object.prototype.hasOwnProperty.call(message, "id") && message.id !== null) {
    if (message.error) {
      return { kind: "error", id: message.id, error: normalizeAcpError(message.error) };
    }
    return { kind: "response", id: message.id, result: message.result };
  }
  if (message.method === "session/update") {
    const event = normalizeSessionUpdate(message.params);
    return { kind: "notification", method: message.method, event };
  }
  return { kind: "notification", method: message.method || null, params: message.params || null };
}

export function createAntigravityAcpClient({
  officialSupportConfirmed = false,
  policyApproved = false,
  transport = null,
  clientInfo = ACP_DEFAULT_CLIENT_INFO,
  clientCapabilities = {}
} = {}) {
  const statusInfo = getAntigravityAcpStatus({ officialSupportConfirmed, policyApproved });
  let nextId = 1;
  let initialized = null;
  let activePromptHandler = null;
  const pending = new Map();

  function requireEnabled() {
    assertAntigravityAcpEnabled({ officialSupportConfirmed, policyApproved });
    if (!transport || typeof transport.send !== "function") {
      throw new AntigravityAcpError("ACP transport is not configured", 500, "acp_no_transport");
    }
  }

  function handleIncoming(raw) {
    const parsed = parseAcpMessage(raw);
    if (parsed.kind === "response" || parsed.kind === "error") {
      const entry = pending.get(parsed.id);
      if (!entry) return;
      pending.delete(parsed.id);
      if (parsed.kind === "error") entry.reject(parsed.error);
      else entry.resolve(parsed.result);
      return;
    }
    if (parsed.kind === "notification" && parsed.method === "session/update" && parsed.event && activePromptHandler) {
      activePromptHandler(parsed.event);
    }
  }

  if (statusInfo.enabled && transport && typeof transport.onMessage === "function") {
    transport.onMessage(handleIncoming);
  }

  function request(payload) {
    requireEnabled();
    return new Promise((resolve, reject) => {
      pending.set(payload.id, { resolve, reject });
      try {
        Promise.resolve(transport.send(payload)).catch(err => {
          pending.delete(payload.id);
          reject(normalizeAcpError(err));
        });
      } catch (err) {
        pending.delete(payload.id);
        reject(normalizeAcpError(err));
      }
    });
  }

  return {
    status() {
      return { ...statusInfo, initialized: Boolean(initialized) };
    },
    async initialize() {
      const req = buildInitializeRequest(nextId++, { clientInfo, clientCapabilities });
      const result = await request(req);
      initialized = validateInitializeResult(result);
      return initialized;
    },
    async newSession({ cwd, mcpServers = [] } = {}) {
      requireEnabled();
      if (!initialized) {
        throw new AntigravityAcpError("ACP client must be initialized before session/new", 409, "acp_not_initialized");
      }
      const req = buildSessionNewRequest(nextId++, { cwd, mcpServers });
      const result = await request(req);
      if (!result || typeof result.sessionId !== "string" || !result.sessionId) {
        throw new AntigravityAcpError("ACP session/new returned invalid sessionId", 502, "acp_invalid_response");
      }
      return { sessionId: result.sessionId };
    },
    async prompt({ sessionId, prompt, onEvent } = {}) {
      requireEnabled();
      if (!initialized) {
        throw new AntigravityAcpError("ACP client must be initialized before session/prompt", 409, "acp_not_initialized");
      }
      const req = buildSessionPromptRequest(nextId++, { sessionId, prompt });
      const previous = activePromptHandler;
      activePromptHandler = typeof onEvent === "function" ? onEvent : null;
      try {
        return await request(req);
      } finally {
        activePromptHandler = previous;
      }
    },
    async cancel({ sessionId } = {}) {
      requireEnabled();
      const note = buildSessionCancelNotification({ sessionId });
      await transport.send(note);
    },
    async close() {
      for (const [, entry] of pending) {
        entry.reject(new AntigravityAcpError("ACP client closed", 499, "acp_closed"));
      }
      pending.clear();
      activePromptHandler = null;
      initialized = null;
      if (transport && typeof transport.close === "function") {
        await transport.close();
      }
    }
  };
}
