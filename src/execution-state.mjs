export const TERMINAL_EXECUTION_STATES = new Set([
  "completed",
  "failed",
  "interrupted"
]);

export function isExecutionActive(state) {
  return (
    state === "running" ||
    state === "waiting_for_approval" ||
    state === "waiting_for_input"
  );
}

export function isExecutionTerminal(state) {
  return TERMINAL_EXECUTION_STATES.has(state);
}

export function codexTurnStatusToExecutionState(status) {
  switch (String(status || "").toLowerCase()) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "inprogress":
    case "in_progress":
    case "in-progress":
      return "running";
    default:
      return "completed";
  }
}

export function codexThreadStatusToExecutionState(status) {
  if (!status || typeof status !== "object") return "idle";

  const value = status;
  const type = String(value.type || "").toLowerCase();

  if (type === "systemerror" || type === "system_error" || type === "system-error") {
    return "failed";
  }

  if (type !== "active") return "idle";

  const rawFlags = Array.isArray(value.activeFlags)
    ? value.activeFlags
    : Array.isArray(value.active_flags)
      ? value.active_flags
      : [];
  const flags = rawFlags.map(flag => String(flag).toLowerCase());

  if (flags.some(flag =>
    flag === "waitingonapproval" ||
    flag === "waiting_on_approval" ||
    flag === "waiting-on-approval"
  )) {
    return "waiting_for_approval";
  }

  if (flags.some(flag =>
    flag === "waitingonuserinput" ||
    flag === "waiting_on_user_input" ||
    flag === "waiting-on-user-input"
  )) {
    return "waiting_for_input";
  }

  return "running";
}

export function openCodeIdleOutcomeToExecutionState(outcome) {
  switch (String(outcome || "").toLowerCase()) {
    case "succeeded":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
      return "interrupted";
    default:
      return "idle";
  }
}

// ---------- Canonical run state machine (FX02 / #980) ----------

export const CANONICAL_RUN_STATES = new Set([
  "queued",
  "running",
  "awaiting_approval",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
  "unknown"
]);

export const TERMINAL_RUN_STATES = new Set([
  "succeeded",
  "failed",
  "cancelled"
]);

export const CONNECTION_STATES = new Set([
  "connected",
  "connecting",
  "reconnecting",
  "offline",
  "disconnected"
]);

const ALLOWED_RUN_TRANSITIONS = Object.freeze({
  queued: new Set(["running", "awaiting_approval", "cancelling", "cancelled", "failed", "unknown"]),
  running: new Set(["awaiting_approval", "cancelling", "succeeded", "failed", "cancelled", "unknown"]),
  awaiting_approval: new Set(["running", "cancelling", "failed", "cancelled", "unknown"]),
  cancelling: new Set(["cancelled", "succeeded", "failed", "unknown"]),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  // unknown is resolved only via authoritative server query (reconcileUnknownRunState)
  unknown: new Set()
});

export function isRunTerminal(state) {
  return TERMINAL_RUN_STATES.has(state);
}

export function isRunActive(state) {
  return (
    state === "queued" ||
    state === "running" ||
    state === "awaiting_approval" ||
    state === "cancelling"
  );
}

export function canTransitionRunState(from, to) {
  if (!CANONICAL_RUN_STATES.has(from) || !CANONICAL_RUN_STATES.has(to)) return false;
  if (from === to) return true;
  if (TERMINAL_RUN_STATES.has(from)) return false;
  const allowed = ALLOWED_RUN_TRANSITIONS[from];
  return Boolean(allowed && allowed.has(to));
}

export function transitionRunState(current, next) {
  if (!CANONICAL_RUN_STATES.has(current)) {
    return { ok: false, state: "unknown", reason: "invalid_current_state" };
  }
  if (!CANONICAL_RUN_STATES.has(next)) {
    return { ok: false, state: current, reason: "invalid_next_state" };
  }
  if (current === next) {
    return { ok: true, state: current, changed: false };
  }
  if (TERMINAL_RUN_STATES.has(current)) {
    return { ok: false, state: current, reason: "terminal_state_immutable" };
  }
  if (current === "unknown") {
    return { ok: false, state: current, reason: "unknown_requires_query" };
  }
  if (!canTransitionRunState(current, next)) {
    return { ok: false, state: current, reason: "transition_not_allowed" };
  }
  return { ok: true, state: next, changed: true };
}

export function reconcileUnknownRunState(queriedState) {
  if (!CANONICAL_RUN_STATES.has(queriedState) || queriedState === "unknown") {
    return { ok: false, state: "unknown", autoResend: false, reason: "unresolved" };
  }
  return { ok: true, state: queriedState, autoResend: false };
}

export function toCanonicalRunState(legacyState) {
  switch (String(legacyState || "").toLowerCase()) {
    case "queued":
      return "queued";
    case "running":
    case "waiting_for_input":
      return "running";
    case "waiting_for_approval":
    case "awaiting_approval":
      return "awaiting_approval";
    case "cancelling":
      return "cancelling";
    case "completed":
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
      return "cancelled";
    default:
      return "unknown";
  }
}
