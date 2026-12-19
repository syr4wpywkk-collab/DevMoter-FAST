export async function recoverAfterEventOpen(refresh, report) {
  let error = null;
  try {
    await refresh();
  } catch (failure) {
    error = failure;
  }
  report(error);
}

// ---------- Event envelope validation & cursor recovery (FX02 / #980) ----------

export const EVENT_ENVELOPE_SCHEMA_VERSION = 1;
export const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;
export const MAX_EVENT_DEPTH = 8;

export const ALLOWED_EVENT_KINDS = new Set([
  "run.queued",
  "run.started",
  "run.progress",
  "run.approval_requested",
  "run.approval_resolved",
  "run.cancelling",
  "run.succeeded",
  "run.failed",
  "run.cancelled",
  "run.unknown",
  "snapshot"
]);

function measureDepth(value, current = 0, maxDepth = MAX_EVENT_DEPTH) {
  if (current > maxDepth) return current;
  if (value === null || typeof value !== "object") return current;
  let deepest = current + 1;
  if (deepest > maxDepth) return deepest;
  const values = Array.isArray(value) ? value : Object.values(value);
  for (const item of values) {
    const childDepth = measureDepth(item, current + 1, maxDepth);
    if (childDepth > deepest) deepest = childDepth;
    if (deepest > maxDepth) return deepest;
  }
  return deepest;
}

export function validateEventEnvelope(
  event,
  {
    schemaVersion = EVENT_ENVELOPE_SCHEMA_VERSION,
    allowedKinds = ALLOWED_EVENT_KINDS,
    maxPayloadBytes = MAX_EVENT_PAYLOAD_BYTES,
    maxDepth = MAX_EVENT_DEPTH
  } = {}
) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return { ok: false, reason: "invalid_envelope" };
  }
  if (event.schemaVersion !== schemaVersion) {
    return { ok: false, reason: "unsupported_schema_version" };
  }
  for (const field of ["eventId", "runId", "sessionId", "occurredAt", "kind"]) {
    if (typeof event[field] !== "string" || event[field].length === 0) {
      return { ok: false, reason: `missing_${field}` };
    }
  }
  if (!Number.isInteger(event.sequence) || event.sequence < 1) {
    return { ok: false, reason: "invalid_sequence" };
  }
  if (!allowedKinds.has(event.kind)) {
    return { ok: false, reason: "unknown_event_kind" };
  }
  const payload = event.payload ?? {};
  if (typeof payload !== "object" || payload === null) {
    return { ok: false, reason: "invalid_payload" };
  }
  if (measureDepth(payload, 0, maxDepth) > maxDepth) {
    return { ok: false, reason: "payload_depth_exceeded" };
  }
  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch {
    return { ok: false, reason: "payload_not_serializable" };
  }
  if (Buffer.byteLength(serialized, "utf8") > maxPayloadBytes) {
    return { ok: false, reason: "payload_size_exceeded" };
  }
  return { ok: true, event };
}

export function createEventStreamTracker({
  lastSequence = 0,
  seenEventIds = [],
  maxSeenIds = 4096
} = {}) {
  let cursor = Number.isInteger(lastSequence) && lastSequence >= 0 ? lastSequence : 0;
  const seen = new Set(seenEventIds);

  function remember(eventId) {
    seen.add(eventId);
    while (seen.size > maxSeenIds) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  return {
    apply(event, validationOptions) {
      const check = validateEventEnvelope(event, validationOptions);
      if (!check.ok) {
        return {
          status: "invalid",
          reason: check.reason,
          cursor,
          expectedSequence: cursor + 1,
          needsSnapshot: false
        };
      }
      if (seen.has(event.eventId)) {
        return {
          status: "duplicate",
          cursor,
          expectedSequence: cursor + 1,
          needsSnapshot: false
        };
      }
      const expected = cursor + 1;
      if (event.sequence < expected) {
        remember(event.eventId);
        return {
          status: "out_of_order",
          cursor,
          expectedSequence: expected,
          needsSnapshot: false
        };
      }
      if (event.sequence > expected) {
        return {
          status: "gap",
          cursor,
          expectedSequence: expected,
          receivedSequence: event.sequence,
          needsSnapshot: true
        };
      }
      remember(event.eventId);
      cursor = event.sequence;
      return {
        status: "applied",
        event,
        cursor,
        expectedSequence: cursor + 1,
        needsSnapshot: false
      };
    },
    resetToSnapshot({ cursor: nextCursor = 0, seenEventIds: nextSeen = [] } = {}) {
      cursor = Number.isInteger(nextCursor) && nextCursor >= 0 ? nextCursor : 0;
      seen.clear();
      for (const id of nextSeen) remember(id);
      return cursor;
    },
    cursor: () => cursor,
    seenCount: () => seen.size
  };
}
