// Local diagnostic observability (FX08 / #972).
// Zero-dependency baseline: does NOT replace Security Agent / Sentinel or
// server/auth-audit.mjs. Diagnostic logs (kind: "diagnostic") and security
// audit logs remain strictly separated.
// External export is OFF by default; Prometheus/Jaeger/Collector are optional.

import fs from "node:fs";
import path from "node:path";
import { redactLogText } from "./secret-redaction.mjs";

const ALLOWED_OUTCOMES = new Set(["ok", "error", "timeout", "cancelled", "denied", "dropped"]);
const ALLOWED_ERROR_CLASSES = new Set([
  "none",
  "auth",
  "timeout",
  "network",
  "validation",
  "disk",
  "backpressure",
  "internal",
  "unknown",
]);
const ALLOWED_EVENT_TYPES = new Set([
  "operation",
  "reconnect",
  "queue",
  "drop",
  "error",
  "lifecycle",
]);

const FORBIDDEN_KEYS = new Set([
  "prompt",
  "response",
  "attachment",
  "attachments",
  "credential",
  "credentials",
  "token",
  "secret",
  "password",
  "cookie",
  "authorization",
  "hostpath",
  "path",
  "cwd",
  "filepath",
]);

const DEFAULT_MAX_QUEUE = 1024;
const DEFAULT_MAX_CARDINALITY = 64;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 3;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function sanitizeCorrelationId(value) {
  if (value == null) return undefined;
  const text = String(value).replace(/[^A-Za-z0-9._:-]/g, "").slice(0, 128);
  return text || undefined;
}

function isLoopbackHost(hostname) {
  const host = String(hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/**
 * Validate an optional observability export target.
 * External destinations are rejected unless explicitly opted in and using HTTPS.
 */
export function validateExportTarget(url, { allowExternal = false } = {}) {
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error("OBSERVABILITY_EXPORT_URL is invalid");
  }
  if (parsed.username || parsed.password) {
    throw new Error("OBSERVABILITY_EXPORT_URL must not embed credentials");
  }
  if (isLoopbackHost(parsed.hostname)) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Local observability export must use http: or https:");
    }
    return parsed;
  }
  if (!allowExternal) {
    throw new Error("External observability export is disabled by default");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("External observability export must use https:");
  }
  return parsed;
}

function rotateFileIfNeeded({ logFile, maxBytes, maxFiles, retentionMs, now }) {
  if (!logFile) return;
  try {
    if (fs.existsSync(logFile)) {
      const stat = fs.statSync(logFile);
      if (stat.size >= maxBytes) {
        for (let i = maxFiles; i >= 1; i -= 1) {
          const src = i === 1 ? logFile : `${logFile}.${i - 1}`;
          const dst = `${logFile}.${i}`;
          if (fs.existsSync(src)) {
            if (i === maxFiles) fs.unlinkSync(dst.replace(/\.[^.]+$/, "") + `.${i}`);
            fs.renameSync(src, dst);
          }
        }
      }
    }
    const cutoff = now() - retentionMs;
    const dir = path.dirname(logFile);
    const base = path.basename(logFile);
    if (fs.existsSync(dir)) {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.startsWith(`${base}.`)) continue;
        const full = path.join(dir, entry);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  } catch {
    // Rotation failures must not throw into callers or weaken authorization.
  }
}

export function createLocalObservability({
  enabled = false,
  exportEnabled = false,
  exportUrl = "",
  allowExternalExport = false,
  secrets = [],
  logFile = "",
  maxQueueSize = DEFAULT_MAX_QUEUE,
  maxAttributeCardinality = DEFAULT_MAX_CARDINALITY,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
  retentionMs = DEFAULT_RETENTION_MS,
  exporter = null,
  now = Date.now,
  onError = () => {},
} = {}) {
  const queue = [];
  const cardinalitySets = new Map();
  let droppedEvents = 0;
  let sinkErrors = 0;
  let validatedTarget = null;

  if (exportEnabled && exportUrl) {
    validatedTarget = validateExportTarget(exportUrl, { allowExternal: allowExternalExport });
  }

  function safeError(err) {
    const raw = err instanceof Error ? err.message : String(err);
    onError(redactLogText(raw, secrets));
  }

  function boundCardinality(key, value) {
    const text = redactLogText(String(value ?? ""), secrets).slice(0, 64);
    let seen = cardinalitySets.get(key);
    if (!seen) {
      seen = new Set();
      cardinalitySets.set(key, seen);
    }
    if (seen.has(text)) return text;
    if (seen.size >= maxAttributeCardinality) return "other";
    seen.add(text);
    return text;
  }

  function sanitizeAttributes(raw = {}) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [k, v] of Object.entries(raw)) {
      const lower = String(k).toLowerCase();
      if (FORBIDDEN_KEYS.has(lower)) continue;
      if (typeof v === "number" && Number.isFinite(v)) {
        out[k] = v;
      } else if (typeof v === "boolean") {
        out[k] = v;
      } else if (typeof v === "string") {
        out[k] = boundCardinality(k, v);
      }
    }
    return out;
  }

  function appendToFile(record) {
    if (!logFile) return;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      rotateFileIfNeeded({ logFile, maxBytes, maxFiles, retentionMs, now });
      fs.appendFileSync(logFile, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (err) {
      sinkErrors += 1;
      safeError(err);
    }
  }

  function recordEvent({
    type = "operation",
    runId,
    sessionId,
    operationId,
    latencyMs,
    outcome = "ok",
    reconnectCount = 0,
    queueDepth = queue.length,
    errorClass = "none",
    message = "",
    attributes = {},
  } = {}) {
    if (!enabled) return null;

    if (queue.length >= maxQueueSize) {
      droppedEvents += 1;
      return null;
    }

    const safeType = ALLOWED_EVENT_TYPES.has(type) ? type : "operation";
    const safeOutcome = ALLOWED_OUTCOMES.has(outcome) ? outcome : "error";
    const safeErrorClass = ALLOWED_ERROR_CLASSES.has(errorClass) ? errorClass : "unknown";

    const entry = {
      kind: "diagnostic",
      at: now(),
      type: safeType,
      runId: sanitizeCorrelationId(runId),
      sessionId: sanitizeCorrelationId(sessionId),
      operationId: sanitizeCorrelationId(operationId),
      latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Number(latencyMs)) : undefined,
      outcome: safeOutcome,
      reconnectCount: Number.isFinite(reconnectCount) ? Math.max(0, Math.trunc(reconnectCount)) : 0,
      queueDepth: Number.isFinite(queueDepth) ? Math.max(0, Math.trunc(queueDepth)) : queue.length,
      droppedEvents,
      errorClass: safeErrorClass,
      message: message ? redactLogText(String(message), secrets).slice(0, 512) : undefined,
      attributes: sanitizeAttributes(attributes),
    };

    queue.push(entry);
    appendToFile(entry);
    return entry;
  }

  async function flush() {
    if (!enabled || !exportEnabled || !validatedTarget || typeof exporter !== "function") {
      return { exported: 0, dropped: droppedEvents };
    }
    const batch = queue.splice(0, queue.length);
    if (!batch.length) return { exported: 0, dropped: droppedEvents };
    try {
      await exporter(validatedTarget, batch);
      return { exported: batch.length, dropped: droppedEvents };
    } catch (err) {
      sinkErrors += 1;
      droppedEvents += batch.length;
      safeError(err);
      return { exported: 0, dropped: droppedEvents };
    }
  }

  function readEvents({ authorized = false, limit = 100 } = {}) {
    if (!authorized) {
      return { ok: false, error: "unauthorized", events: [] };
    }
    const bounded = Math.max(1, Math.min(maxQueueSize, Number(limit) || 100));
    return {
      ok: true,
      kind: "diagnostic",
      events: queue.slice(-bounded),
      droppedEvents,
      sinkErrors,
    };
  }

  return {
    enabled: Boolean(enabled),
    exportEnabled: Boolean(exportEnabled && validatedTarget),
    recordEvent,
    flush,
    readEvents,
    stats() {
      return {
        queueDepth: queue.length,
        droppedEvents,
        sinkErrors,
        cardinalityKeys: cardinalitySets.size,
      };
    },
  };
}
