function eventProps(payload) {
  if (!payload || typeof payload !== "object") return {};
  return payload.properties ?? payload.data ?? payload;
}

// The DevMoter server rewrites every OpenCode generation's SSE stream into one
// canonical vocabulary (server/opencode-adapter.mjs canonicalOpenCodeEvent),
// so the browser handles each event once, whatever OpenCode version runs.
export function normalizeOpenCodeEvent(payload) {
  const type = typeof payload?.type === "string" ? payload.type : "";
  const props = eventProps(payload);
  // OpenCode 1.x does not repeat the session id at the top of every event:
  // message.part.updated carries it only on the nested part (partBase) and
  // message.updated/message.removed only on the nested message info. Without
  // those fallbacks a delayed event from a previously selected session looks
  // session-less and can render into the newly selected session.
  const sessionID =
    props?.sessionID ??
    props?.sessionId ??
    props?.session?.id ??
    props?.part?.sessionID ??
    props?.part?.sessionId ??
    props?.info?.sessionID ??
    props?.info?.sessionId ??
    null;

  let category = "other";
  let kind = null;
  let phase = null;
  let messageID = null;
  let partID = null;
  let text = null;
  let delta = null;
  let executionState = null;
  let retry = null;

  if (type === "message.part.updated") {
    const part = props?.part;
    category = part?.type === "tool" ? "tool" : "part";
    kind = typeof part?.type === "string" ? part.type : null;
    phase = "updated";
    messageID = part?.messageID ?? null;
    partID = part?.id ?? null;
    text = typeof part?.text === "string" ? part.text : null;
    delta = typeof props?.delta === "string" ? props.delta : null;
  } else if (type === "message.part.delta") {
    category = "part";
    phase = "delta";
    messageID = props?.messageID ?? null;
    partID = props?.partID ?? null;
    // OpenCode may stream tool or metadata changes through this event too.
    // Only the text field belongs in the visible assistant transcript.
    delta =
      props?.field == null || props.field === "text"
        ? (typeof props?.delta === "string" ? props.delta : "")
        : null;
  } else if (
    type === "session.text.started" ||
    type === "session.text.delta" ||
    type === "session.text.ended" ||
    type === "session.reasoning.started" ||
    type === "session.reasoning.delta" ||
    type === "session.reasoning.ended"
  ) {
    category = "part";
    kind = type.includes(".reasoning.") ? "reasoning" : "text";
    phase = type.endsWith(".started") ? "started" : type.endsWith(".ended") ? "ended" : "delta";
    messageID = props?.assistantMessageID ?? props?.messageID ?? null;
    partID = props?.partID ?? props?.ordinal ?? null;
    text = typeof props?.text === "string" ? props.text : null;
    delta = typeof props?.delta === "string" ? props.delta : null;
  } else if (type === "session.status") {
    category = "status";
    const status = String(props?.status?.type || "");
    if (status === "busy" || status === "retry") executionState = "running";
    if (status === "retry") {
      retry = {
        attempt: Number.isFinite(Number(props?.status?.attempt)) ? Number(props.status.attempt) : null,
        message: typeof props?.status?.message === "string" ? props.status.message : ""
      };
    }
    if (status === "idle") executionState = "completed";
  } else if (type === "session.idle") {
    category = "status";
    executionState = "completed";
  } else if (type === "session.error") {
    category = "status";
    executionState = "failed";
  }

  return {
    type,
    props,
    sessionID,
    category,
    kind,
    phase,
    messageID,
    partID,
    text,
    delta,
    executionState,
    retry
  };
}

export function mergeOpenCodeStreamText(current, event) {
  const existing = String(current ?? "");
  if (typeof event?.text === "string") return event.text;
  if (typeof event?.delta === "string") return existing + event.delta;
  return existing;
}
