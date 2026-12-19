/**
 * Unified AI chat protocol, capability discovery, and typed model selection contract
 * for FX03 (#975).
 *
 * Pure, dependency-free module so existing backends (api-chat, codex, opencode,
 * qwen-chat, devin-chat, acp) can adopt it incrementally without changing
 * existing history IDs, routing, or runtime ownership.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze({
  acp: "1",
  "ag-ui": "1"
});

export const CAPABILITY_KEYS = Object.freeze([
  "streaming",
  "reasoning",
  "tools",
  "attachments",
  "approvals",
  "stop",
  "history",
  "branching"
]);

export const DEFAULT_BACKEND_CAPABILITIES = Object.freeze({
  "api-chat": Object.freeze({
    streaming: true,
    reasoning: true,
    tools: true,
    attachments: true,
    approvals: false,
    stop: true,
    history: true,
    branching: false
  }),
  codex: Object.freeze({
    streaming: true,
    reasoning: true,
    tools: true,
    attachments: true,
    approvals: true,
    stop: true,
    history: true,
    branching: false
  }),
  opencode: Object.freeze({
    streaming: true,
    reasoning: true,
    tools: true,
    attachments: false,
    approvals: true,
    stop: true,
    history: true,
    branching: false
  }),
  "qwen-chat": Object.freeze({
    streaming: true,
    reasoning: true,
    tools: false,
    attachments: false,
    approvals: false,
    stop: true,
    history: true,
    branching: false
  }),
  "devin-chat": Object.freeze({
    streaming: true,
    reasoning: false,
    tools: true,
    attachments: false,
    approvals: true,
    stop: true,
    history: true,
    branching: false
  }),
  acp: Object.freeze({
    streaming: true,
    reasoning: false,
    tools: true,
    attachments: false,
    approvals: false,
    stop: true,
    history: false,
    branching: false
  })
});

export function describeBackendCapabilities(backendId, overrides = null) {
  const id = String(backendId || "").trim();
  const base = DEFAULT_BACKEND_CAPABILITIES[id] || {
    streaming: false,
    reasoning: false,
    tools: false,
    attachments: false,
    approvals: false,
    stop: false,
    history: false,
    branching: false
  };
  const capabilities = {};
  for (const key of CAPABILITY_KEYS) {
    capabilities[key] = overrides && typeof overrides[key] === "boolean"
      ? overrides[key]
      : Boolean(base[key]);
  }
  const unsupported = CAPABILITY_KEYS.filter(key => !capabilities[key]);
  return { backendId: id, capabilities, unsupported };
}

const MODEL_ID_PART = /^[A-Za-z0-9._:/-]+$/;
const ALLOWED_REASONING = new Set(["none", "low", "medium", "high", "xhigh", "default"]);

/**
 * Format a typed model selection ID: `<provider>+<model>+<reasoning>`.
 */
export function formatModelSelectionId({ provider, model, reasoning = "default" } = {}) {
  const p = String(provider || "").trim();
  const m = String(model || "").trim();
  const r = String(reasoning || "default").trim().toLowerCase();
  if (!p || !MODEL_ID_PART.test(p)) throw new Error("Invalid model provider");
  if (!m || !MODEL_ID_PART.test(m)) throw new Error("Invalid model identifier");
  if (!ALLOWED_REASONING.has(r)) throw new Error("Invalid reasoning level");
  return `${p}+${m}+${r}`;
}

/**
 * Parse a typed model selection ID (`<provider>+<model>+<reasoning>`).
 * Returns null if malformed.
 */
export function parseModelSelectionId(raw) {
  if (typeof raw !== "string") return null;
  const parts = raw.trim().split("+");
  if (parts.length !== 3) return null;
  const [provider, model, reasoning] = parts;
  if (!provider || !MODEL_ID_PART.test(provider)) return null;
  if (!model || !MODEL_ID_PART.test(model)) return null;
  const normalizedReasoning = reasoning.toLowerCase();
  if (!ALLOWED_REASONING.has(normalizedReasoning)) return null;
  return { provider, model, reasoning: normalizedReasoning };
}

/**
 * Verify a requested model selection against the live server catalog right before
 * execution. Never silently falls back to a different or more expensive model.
 *
 * @param {string|{provider:string,model:string,reasoning?:string}} selection
 * @param {Array<{provider:string,model:string,available?:boolean,reasoningLevels?:string[]}>} catalog
 */
export function verifyModelSelection(selection, catalog) {
  const parsed = typeof selection === "string"
    ? parseModelSelectionId(selection)
    : selection && typeof selection === "object"
      ? {
          provider: String(selection.provider || "").trim(),
          model: String(selection.model || "").trim(),
          reasoning: String(selection.reasoning || "default").trim().toLowerCase()
        }
      : null;

  if (!parsed || !parsed.provider || !parsed.model || !ALLOWED_REASONING.has(parsed.reasoning)) {
    return {
      ok: false,
      code: "invalid_model_id",
      error: "Model selection must be a valid provider+model+reasoning ID."
    };
  }

  if (!Array.isArray(catalog)) {
    return {
      ok: false,
      code: "provider_unavailable",
      error: `Model catalog is unavailable for provider "${parsed.provider}".`
    };
  }

  const providerEntries = catalog.filter(entry => entry && entry.provider === parsed.provider);
  if (providerEntries.length === 0) {
    return {
      ok: false,
      code: "provider_unavailable",
      error: `Provider "${parsed.provider}" is not available.`
    };
  }

  const match = providerEntries.find(entry => entry.model === parsed.model);
  if (!match || match.available === false) {
    return {
      ok: false,
      code: "model_not_found",
      error: `Model "${parsed.provider}+${parsed.model}" is no longer available. Select another model explicitly.`
    };
  }

  if (Array.isArray(match.reasoningLevels) && match.reasoningLevels.length > 0) {
    if (!match.reasoningLevels.map(v => String(v).toLowerCase()).includes(parsed.reasoning)) {
      return {
        ok: false,
        code: "reasoning_unsupported",
        error: `Reasoning level "${parsed.reasoning}" is not supported for "${parsed.provider}+${parsed.model}".`
      };
    }
  }

  return {
    ok: true,
    id: formatModelSelectionId(parsed),
    selection: parsed
  };
}

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD))=[^\s"'`]+/gi
];

/**
 * Redact common credential/token patterns before displaying errors, toasts,
 * or persisted protocol logs.
 */
export function redactSecrets(input) {
  let text = String(input ?? "");
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (match, envName) => {
      if (typeof envName === "string" && envName.length > 0) return `${envName}=[REDACTED]`;
      if (/^Bearer\s+/i.test(match)) return "Bearer [REDACTED]";
      return "[REDACTED]";
    });
  }
  return text;
}

/**
 * Adapt an AG-UI or ACP event into the unified chat event contract.
 * Unknown event types and protocol version mismatches are returned as safe
 * structured events instead of throwing.
 */
export function normalizeProtocolEvent(source, rawEvent, { expectedVersion } = {}) {
  const protocol = String(source || "").trim().toLowerCase();
  const requiredVersion = expectedVersion !== undefined
    ? String(expectedVersion)
    : SUPPORTED_PROTOCOL_VERSIONS[protocol];

  if (!requiredVersion) {
    return {
      type: "protocol.unknown_source",
      safe: true,
      source: protocol,
      message: `Unsupported protocol source: ${redactSecrets(protocol)}`
    };
  }

  if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
    return {
      type: "protocol.invalid_event",
      safe: true,
      source: protocol,
      message: "Event payload must be a plain object."
    };
  }

  const version = rawEvent.protocolVersion ?? rawEvent.version;
  if (version !== undefined && String(version) !== requiredVersion) {
    return {
      type: "protocol.version_mismatch",
      safe: true,
      source: protocol,
      expectedVersion: requiredVersion,
      receivedVersion: String(version),
      message: `Protocol version mismatch for ${protocol}: expected ${requiredVersion}, received ${String(version)}`
    };
  }

  if (protocol === "acp") {
    const method = String(rawEvent.method || "");
    const params = rawEvent.params && typeof rawEvent.params === "object" ? rawEvent.params : {};
    if (method === "session/update") {
      const update = params.update && typeof params.update === "object" ? params.update : {};
      const kind = String(update.sessionUpdate || "");
      if (kind === "agent_message_chunk") {
        return {
          type: "message.delta",
          source: "acp",
          sessionId: params.sessionId ? String(params.sessionId) : null,
          text: String(update.content?.text ?? "")
        };
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        return {
          type: "tool.state",
          source: "acp",
          sessionId: params.sessionId ? String(params.sessionId) : null,
          toolCallId: update.toolCallId ? String(update.toolCallId) : null,
          status: String(update.status || "running"),
          title: update.title ? redactSecrets(update.title) : ""
        };
      }
    }
    if (method === "session/error") {
      return {
        type: "run.error",
        source: "acp",
        sessionId: params.sessionId ? String(params.sessionId) : null,
        message: redactSecrets(params.message || "ACP session error")
      };
    }
    return {
      type: "protocol.unknown_event",
      safe: true,
      source: "acp",
      eventType: method || "(missing)",
      message: `Unhandled ACP event: ${redactSecrets(method || "(missing)")}`
    };
  }

  if (protocol === "ag-ui") {
    const eventType = String(rawEvent.type || "");
    switch (eventType) {
      case "TEXT_MESSAGE_CONTENT":
        return {
          type: "message.delta",
          source: "ag-ui",
          messageId: rawEvent.messageId ? String(rawEvent.messageId) : null,
          text: String(rawEvent.delta ?? "")
        };
      case "THINKING_TEXT_MESSAGE_CONTENT":
        return {
          type: "reasoning.delta",
          source: "ag-ui",
          messageId: rawEvent.messageId ? String(rawEvent.messageId) : null,
          text: String(rawEvent.delta ?? "")
        };
      case "TOOL_CALL_START":
      case "TOOL_CALL_END":
        return {
          type: "tool.state",
          source: "ag-ui",
          toolCallId: rawEvent.toolCallId ? String(rawEvent.toolCallId) : null,
          status: eventType === "TOOL_CALL_START" ? "running" : "completed",
          title: rawEvent.toolCallName ? redactSecrets(rawEvent.toolCallName) : ""
        };
      case "RUN_ERROR":
        return {
          type: "run.error",
          source: "ag-ui",
          message: redactSecrets(rawEvent.message || "AG-UI run error")
        };
      case "RUN_FINISHED":
        return {
          type: "run.done",
          source: "ag-ui",
          runId: rawEvent.runId ? String(rawEvent.runId) : null
        };
      default:
        return {
          type: "protocol.unknown_event",
          safe: true,
          source: "ag-ui",
          eventType: eventType || "(missing)",
          message: `Unhandled AG-UI event: ${redactSecrets(eventType || "(missing)")}`
        };
    }
  }

  return {
    type: "protocol.unknown_source",
    safe: true,
    source: protocol,
    message: `Unsupported protocol source: ${redactSecrets(protocol)}`
  };
}
