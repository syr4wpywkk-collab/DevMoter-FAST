// Per-route byte limits, body-read timeout, and concurrency limits for the
// OpenCode relay boundary (#51 / S06).

export const OPENCODE_RELAY_DEFAULTS = Object.freeze({
  defaultBodyBytes: 256 * 1024,
  bodyTimeoutMs: 15_000,
  upstreamTimeoutMs: 30_000,
  maxConcurrentRequests: 32,
  maxConcurrentStreams: 16
});

// Explicit real-byte request body limits per OpenCode relay route.
// Keys match `METHOD <template>` from server/proxy-route-policy.mjs and
// opencodeSessionRoute() in server.mjs.
const ROUTE_BODY_LIMIT_ENTRIES = Object.freeze([
  ["POST /api/session", 64 * 1024],
  ["POST /api/session/{id}/agent", 16 * 1024],
  ["POST /api/session/{id}/model", 16 * 1024],
  ["POST /api/session/{id}/shell", 256 * 1024],
  ["POST /api/session/{id}/command", 256 * 1024],
  ["POST /api/session/{id}/prompt", 2 * 1024 * 1024],
  ["POST /api/session/{id}/permission/{rid}/reply", 64 * 1024],
  ["POST /api/session/{id}/question/{rid}/reply", 256 * 1024],
  ["POST /api/session/{id}/interrupt", 16 * 1024],
  ["POST /api/session/{id}/question/{rid}/reject", 16 * 1024]
]);

export const OPENCODE_PROXY_ROUTE_BODY_LIMITS = new Map(ROUTE_BODY_LIMIT_ENTRIES);

export function parsePositiveIntEnv(rawValue, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return fallback;
  }
  const parsed = Number(rawValue);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < min) {
    return fallback;
  }
  return Math.min(parsed, max);
}

export function resolveOpenCodeRouteBodyLimit(method, template) {
  const normalizedMethod = String(method || "").toUpperCase();
  if (normalizedMethod === "GET" || normalizedMethod === "HEAD") return 0;
  const key = `${normalizedMethod} ${String(template || "")}`;
  return OPENCODE_PROXY_ROUTE_BODY_LIMITS.get(key) ?? OPENCODE_RELAY_DEFAULTS.defaultBodyBytes;
}

export function createConcurrencyLimiter({ maxConcurrent }) {
  const limit = Number.isInteger(maxConcurrent) && maxConcurrent > 0
    ? maxConcurrent
    : OPENCODE_RELAY_DEFAULTS.maxConcurrentRequests;
  let active = 0;

  return {
    tryAcquire() {
      if (active >= limit) return null;
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
      };
    },
    getStats() {
      return { active, maxConcurrent: limit };
    }
  };
}

function createBodyError(message, { status, code, limitBytes, closeConnection = false }) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (Number.isFinite(limitBytes)) error.limitBytes = limitBytes;
  if (closeConnection) error.closeConnection = true;
  return error;
}

/**
 * Read a request stream into a Buffer while strictly enforcing:
 *  - upfront Content-Length check (fast 413 rejection),
 *  - actual streamed byte count (defeats chunked/spoofed Content-Length),
 *  - bounded read timeout (defeats stalled / slow-body connections).
 */
export async function readBoundedBody(req, { maxBytes = OPENCODE_RELAY_DEFAULTS.defaultBodyBytes, timeoutMs = 0 } = {}) {
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : OPENCODE_RELAY_DEFAULTS.defaultBodyBytes;

  const rawContentLength = req?.headers?.["content-length"];
  if (rawContentLength !== undefined) {
    const headerValue = Array.isArray(rawContentLength) ? rawContentLength[0] : String(rawContentLength);
    if (/^\s*\d+\s*$/.test(headerValue)) {
      const declaredBytes = Number(headerValue.trim());
      if (Number.isSafeInteger(declaredBytes) && declaredBytes > limit) {
        req.pause?.();
        throw createBodyError("Request body too large", {
          status: 413,
          code: "BODY_TOO_LARGE",
          limitBytes: limit,
          closeConnection: true
        });
      }
    }
  }

  if (req?.readableEnded) return Buffer.alloc(0);

  return await new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        reject(err);
      } else {
        resolve(result);
      }
    };

    const onData = chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > limit) {
        req.pause?.();
        finish(createBodyError("Request body too large", {
          status: 413,
          code: "BODY_TOO_LARGE",
          limitBytes: limit,
          closeConnection: true
        }));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      finish(null, Buffer.concat(chunks, totalBytes));
    };

    const onError = error => {
      finish(error);
    };

    const onAborted = () => {
      finish(createBodyError("Request aborted", {
        status: 499,
        code: "BODY_ABORTED"
      }));
    };

    const onClose = () => {
      if (!req.complete) {
        finish(createBodyError("Request aborted", {
          status: 499,
          code: "BODY_ABORTED"
        }));
      }
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        req.pause?.();
        finish(createBodyError("Request body timed out", {
          status: 408,
          code: "BODY_TIMEOUT",
          closeConnection: true
        }));
      }, timeoutMs);
    }

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}
