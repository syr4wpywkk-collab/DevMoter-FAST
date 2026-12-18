import { createHash } from "node:crypto";

const DEFAULT_MAX_KEY_LENGTH = 160;
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_IN_FLIGHT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 1000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

const REPLAYABLE_RESPONSE_HEADERS = new Set([
  "content-type",
  "cache-control",
  "retry-after",
  "x-content-type-options",
  "referrer-policy",
  "content-security-policy",
  "cross-origin-resource-policy"
]);

function readSingleHeader(raw) {
  if (raw === undefined || raw === null) return { present: false, value: "", multiple: false };
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { present: false, value: "", multiple: false };
    if (raw.length > 1) return { present: true, value: "", multiple: true };
    return { present: true, value: String(raw[0]), multiple: false };
  }
  return { present: true, value: String(raw), multiple: false };
}

export function resolveIdempotencyPrincipal({
  ownerSession = null,
  ssoSession = null,
  basicAuthenticated = false,
  basicUsername = ""
} = {}) {
  if (ownerSession && typeof ownerSession === "object") {
    const provider = String(ownerSession.provider || ownerSession.identity?.provider || "owner").trim() || "owner";
    const subject = String(ownerSession.identity?.subject || ownerSession.ownerId || "").trim();
    if (subject) return `owner:${provider}:${subject}`;
    const sessionId = String(ownerSession.id || "").trim();
    if (sessionId) return `owner-session:${sessionId}`;
  }
  if (ssoSession && typeof ssoSession === "object") {
    const subject = String(ssoSession.sub || ssoSession.subject || ssoSession.userId || ssoSession.id || "").trim();
    if (subject) return `sso:${subject}`;
  }
  if (basicAuthenticated) {
    const username = String(basicUsername || "devmoter").trim() || "devmoter";
    return `basic:${username}`;
  }
  return null;
}

function countRawHeaderOccurrences(rawHeaders) {
  let pocketCount = 0;
  let standardCount = 0;
  if (!Array.isArray(rawHeaders)) return { pocketCount, standardCount };
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const lower = String(rawHeaders[i] || "").toLowerCase();
    if (lower === "x-pocket-operation-id") pocketCount += 1;
    else if (lower === "idempotency-key") standardCount += 1;
  }
  return { pocketCount, standardCount };
}

export function extractIdempotencyKey(headers, { maxLength = DEFAULT_MAX_KEY_LENGTH, rawHeaders = null } = {}) {
  const source = headers && typeof headers === "object" ? headers : {};
  const pocket = readSingleHeader(source["x-pocket-operation-id"]);
  const standard = readSingleHeader(source["idempotency-key"]);
  const rawCounts = countRawHeaderOccurrences(rawHeaders);

  if (pocket.multiple || standard.multiple || rawCounts.pocketCount > 1 || rawCounts.standardCount > 1) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_INVALID",
      error: "Multiple idempotency key headers are not allowed"
    };
  }

  const pocketValue = pocket.present ? pocket.value.trim() : "";
  const standardValue = standard.present ? standard.value.trim() : "";

  if (pocketValue && standardValue && pocketValue !== standardValue) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_INVALID",
      error: "Conflicting idempotency key headers"
    };
  }

  const key = pocketValue || standardValue;
  if (!key) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_REQUIRED",
      error: "Idempotency key (x-pocket-operation-id) is required for OpenCode mutation requests"
    };
  }

  if (key.length > maxLength) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_INVALID",
      error: "Operation ID must be 160 characters or fewer"
    };
  }

  if (CONTROL_CHAR_PATTERN.test(key)) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_INVALID",
      error: "Idempotency key contains invalid characters"
    };
  }

  return { ok: true, key };
}

function buildCompositeKey(principal, scope, key) {
  return createHash("sha256")
    .update(JSON.stringify([String(principal), String(scope), String(key)]))
    .digest("hex");
}

function filterReplayHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    if (!REPLAYABLE_RESPONSE_HEADERS.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.map(String).join(", ") : String(value);
  }
  return out;
}

export function createOpenCodeIdempotencyStore({
  ttlMs = DEFAULT_TTL_MS,
  inFlightTtlMs = DEFAULT_IN_FLIGHT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES
} = {}) {
  const entries = new Map();

  function prune(now) {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    begin(principal, scope, key, now = Date.now()) {
      prune(now);
      const compositeKey = buildCompositeKey(principal, scope, key);
      const existing = entries.get(compositeKey);
      if (existing) {
        if (existing.state === "completed") {
          return { status: "replay", response: existing.response };
        }
        if (existing.state === "in_flight") {
          return { status: "in_progress" };
        }
        return { status: "unreplayable" };
      }

      const token = Symbol("opencode-idempotency");
      entries.set(compositeKey, {
        state: "in_flight",
        token,
        expiresAt: now + inFlightTtlMs
      });
      prune(now);
      return { status: "execute", compositeKey, token };
    },

    complete(compositeKey, token, captured, now = Date.now()) {
      const existing = entries.get(compositeKey);
      if (!existing || existing.token !== token) return;

      const statusCode = Number(captured?.statusCode || 0);
      if (statusCode < 200 || statusCode >= 500) {
        entries.delete(compositeKey);
        return;
      }

      const body = Buffer.isBuffer(captured?.body)
        ? Buffer.from(captured.body)
        : Buffer.from(captured?.body || "");

      if (captured?.oversized || body.length > maxResponseBytes) {
        entries.set(compositeKey, {
          state: "unreplayable",
          expiresAt: now + ttlMs
        });
        prune(now);
        return;
      }

      entries.set(compositeKey, {
        state: "completed",
        response: {
          statusCode,
          headers: filterReplayHeaders(captured?.headers),
          body
        },
        expiresAt: now + ttlMs
      });
      prune(now);
    },

    release(compositeKey, token) {
      const existing = entries.get(compositeKey);
      if (existing && existing.token === token) {
        entries.delete(compositeKey);
      }
    },

    size() {
      return entries.size;
    }
  };
}

function toBufferChunk(chunk, encoding) {
  if (chunk === undefined || chunk === null || typeof chunk === "function") return null;
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === "string") {
    return Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8");
  }
  return Buffer.from(String(chunk), "utf8");
}

export function captureIdempotentResponse(res, { maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES } = {}) {
  const originalWriteHead = res.writeHead;
  const originalWrite = res.write;
  const originalEnd = res.end;

  let statusCode = null;
  let explicitHeaders = {};
  let totalBytes = 0;
  let oversized = false;
  let finished = false;
  const chunks = [];

  function recordChunk(chunk, encoding) {
    if (oversized) return;
    const buf = toBufferChunk(chunk, encoding);
    if (!buf || buf.length === 0) return;
    totalBytes += buf.length;
    if (totalBytes > maxResponseBytes) {
      oversized = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buf);
  }

  res.writeHead = function patchedWriteHead(code, reasonOrHeaders, maybeHeaders) {
    statusCode = Number(code);
    const headerArg = typeof reasonOrHeaders === "object" && reasonOrHeaders !== null
      ? reasonOrHeaders
      : (typeof maybeHeaders === "object" && maybeHeaders !== null ? maybeHeaders : null);
    if (headerArg) {
      explicitHeaders = { ...explicitHeaders, ...filterReplayHeaders(headerArg) };
    }
    return originalWriteHead.apply(this, arguments);
  };

  res.write = function patchedWrite(chunk, encoding) {
    recordChunk(chunk, encoding);
    return originalWrite.apply(this, arguments);
  };

  res.end = function patchedEnd(chunk, encoding) {
    recordChunk(chunk, encoding);
    finished = true;
    return originalEnd.apply(this, arguments);
  };

  return {
    finalize() {
      res.writeHead = originalWriteHead;
      res.write = originalWrite;
      res.end = originalEnd;

      const currentHeaders = typeof res.getHeaders === "function" ? filterReplayHeaders(res.getHeaders()) : {};
      const resolvedStatus = statusCode ?? Number(res.statusCode || 200);
      return {
        finished: finished || Boolean(res.writableEnded),
        statusCode: resolvedStatus,
        headers: { ...currentHeaders, ...explicitHeaders },
        body: oversized ? Buffer.alloc(0) : Buffer.concat(chunks),
        oversized
      };
    }
  };
}

export function replayIdempotentResponse(res, cached, securityHeaders = {}) {
  const headers = {
    ...securityHeaders,
    ...cached.headers,
    "cache-control": "no-store",
    "x-idempotent-replayed": "true"
  };
  res.writeHead(cached.statusCode, headers);
  res.end(cached.body);
}
