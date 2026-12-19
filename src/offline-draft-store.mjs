// FX06 (#973): Minimal, zero-dependency offline draft store contract.
// Keeps drafts strictly isolated by owner/device/project, enforces TTL,
// size limits, LRU eviction, schema versioning, secret detection, and
// explicit purge on logout/unpair/owner change. Never stores credentials,
// auth responses, raw attachments, or full logs, and never auto-replays
// mutations on reconnect.

export const OFFLINE_DRAFT_SCHEMA_VERSION = 1;
export const DEFAULT_DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_MAX_BYTES = 256 * 1024; // 256 KiB total per store
export const DEFAULT_MAX_ENTRIES = 50;

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*["']?[^\s"']{8,}/i
];

export function containsSensitiveDraftContent(text) {
  if (typeof text !== "string" || !text) return false;
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

export function getStorageScopeDescription() {
  return "Drafts are stored locally on this device only, isolated by owner/device/project. " +
    "Credentials, auth responses, attachments, and full logs are never persisted. " +
    "Drafts are never auto-sent on reconnect and are cleared on logout, unpair, or owner change.";
}

export function buildDraftScopeKey({ ownerId, deviceId, projectId, sessionId }) {
  const part = (v, label) => {
    const s = typeof v === "string" ? v.trim() : "";
    if (!s) throw new TypeError(`Missing required scope field: ${label}`);
    return encodeURIComponent(s);
  };
  const base = `v${OFFLINE_DRAFT_SCHEMA_VERSION}:${part(ownerId, "ownerId")}:${part(deviceId, "deviceId")}:${part(projectId, "projectId")}`;
  return sessionId ? `${base}:${part(sessionId, "sessionId")}` : base;
}

export function assertSessionActive(session) {
  if (!session || session.revoked === true || session.loggedOut === true || session.expired === true) {
    const err = new Error("Session is revoked or inactive; server operation rejected.");
    err.code = "SESSION_REVOKED";
    throw err;
  }
}

export function createMemoryBacking() {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      map.set(key, value);
    },
    delete: (key) => map.delete(key),
    entries: () => Array.from(map.entries()),
    clear: () => map.clear()
  };
}

function byteLength(str) {
  return new TextEncoder().encode(String(str)).byteLength;
}

function isValidRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (typeof record.schemaVersion !== "number") return false;
  if (typeof record.ownerId !== "string" || typeof record.deviceId !== "string" || typeof record.projectId !== "string") {
    return false;
  }
  if (typeof record.text !== "string") return false;
  if (typeof record.updatedAt !== "number" || typeof record.lastAccessedAt !== "number") return false;
  if (typeof record.expiresAt !== "number") return false;
  if (typeof record.revision !== "number") return false;
  return true;
}

function migrateRecord(record) {
  if (!record || typeof record !== "object") return null;
  if (record.schemaVersion === 0 && typeof record.text === "string" && record.ownerId && record.deviceId && record.projectId) {
    const now = Date.now();
    return {
      schemaVersion: OFFLINE_DRAFT_SCHEMA_VERSION,
      ownerId: String(record.ownerId),
      deviceId: String(record.deviceId),
      projectId: String(record.projectId),
      sessionId: typeof record.sessionId === "string" ? record.sessionId : undefined,
      kind: "draft",
      text: record.text,
      bytes: byteLength(record.text),
      revision: typeof record.revision === "number" ? record.revision : 1,
      updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : now,
      lastAccessedAt: typeof record.lastAccessedAt === "number" ? record.lastAccessedAt : now,
      expiresAt: typeof record.expiresAt === "number" ? record.expiresAt : now + DEFAULT_DRAFT_TTL_MS
    };
  }
  if (record.schemaVersion === OFFLINE_DRAFT_SCHEMA_VERSION && isValidRecord(record)) {
    return { ...record, kind: "draft", bytes: byteLength(record.text) };
  }
  return null;
}

export function createOfflineDraftStore({
  backing = createMemoryBacking(),
  ttlMs = DEFAULT_DRAFT_TTL_MS,
  maxBytes = DEFAULT_MAX_BYTES,
  maxEntries = DEFAULT_MAX_ENTRIES,
  persistenceEnabled = true,
  now = () => Date.now()
} = {}) {
  function totalBytes() {
    let sum = 0;
    for (const [, raw] of backing.entries()) {
      if (raw && typeof raw.bytes === "number") sum += raw.bytes;
    }
    return sum;
  }

  function sweepExpired() {
    const ts = now();
    let removed = 0;
    for (const [key, raw] of backing.entries()) {
      const migrated = migrateRecord(raw);
      if (!migrated || migrated.expiresAt <= ts) {
        backing.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function evictLruIfNeeded(incomingBytes) {
    sweepExpired();
    if (incomingBytes > maxBytes) {
      const err = new Error("Draft exceeds store byte limit.");
      err.code = "DRAFT_QUOTA_EXCEEDED";
      throw err;
    }
    const items = backing.entries()
      .map(([key, value]) => ({ key, lastAccessedAt: value?.lastAccessedAt ?? 0, bytes: value?.bytes ?? 0 }))
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);

    let count = items.length;
    let bytes = items.reduce((acc, item) => acc + item.bytes, 0);
    while ((count >= maxEntries || bytes + incomingBytes > maxBytes) && items.length > 0) {
      const oldest = items.shift();
      backing.delete(oldest.key);
      count -= 1;
      bytes -= oldest.bytes;
    }
  }

  function saveDraft(scope, text, { expectedRevision } = {}) {
    if (!persistenceEnabled) return { stored: false, reason: "persistence_disabled" };
    if (typeof text !== "string" || !text.trim()) {
      const key = buildDraftScopeKey(scope);
      backing.delete(key);
      return { stored: false, reason: "empty" };
    }
    if (containsSensitiveDraftContent(text)) {
      return { stored: false, reason: "sensitive_content_blocked" };
    }
    const key = buildDraftScopeKey(scope);
    const existingRaw = backing.get(key);
    const existing = existingRaw ? migrateRecord(existingRaw) : null;
    if (expectedRevision !== undefined && (existing?.revision ?? 0) !== expectedRevision) {
      const err = new Error("Draft revision conflict (modified in another tab).");
      err.code = "DRAFT_CONFLICT";
      err.currentRevision = existing?.revision ?? 0;
      throw err;
    }
    const bytes = byteLength(text);
    evictLruIfNeeded(bytes);
    const ts = now();
    const record = {
      schemaVersion: OFFLINE_DRAFT_SCHEMA_VERSION,
      ownerId: scope.ownerId,
      deviceId: scope.deviceId,
      projectId: scope.projectId,
      sessionId: scope.sessionId,
      kind: "draft",
      text,
      bytes,
      revision: (existing?.revision ?? 0) + 1,
      updatedAt: ts,
      lastAccessedAt: ts,
      expiresAt: ts + ttlMs
    };
    backing.set(key, record);
    return { stored: true, key, revision: record.revision, bytes };
  }

  function restoreDraft(scope, { explicit = false } = {}) {
    if (!explicit) {
      const err = new Error("Draft restore requires explicit user selection.");
      err.code = "EXPLICIT_RESTORE_REQUIRED";
      throw err;
    }
    const key = buildDraftScopeKey(scope);
    const raw = backing.get(key);
    if (!raw) return null;
    const record = migrateRecord(raw);
    if (!record) {
      // Corrupted or unsupported schema record: drop it safely.
      backing.delete(key);
      return null;
    }
    if (record.expiresAt <= now()) {
      backing.delete(key);
      return null;
    }
    // Verify scope matches exactly (defense in depth).
    if (record.ownerId !== scope.ownerId || record.deviceId !== scope.deviceId || record.projectId !== scope.projectId) {
      return null;
    }
    const touched = { ...record, lastAccessedAt: now() };
    backing.set(key, touched);
    return {
      text: touched.text,
      revision: touched.revision,
      updatedAt: touched.updatedAt,
      schemaVersion: touched.schemaVersion,
      kind: "draft"
    };
  }

  function clearScope(scope) {
    const key = buildDraftScopeKey(scope);
    return backing.delete(key);
  }

  function clearOwner(ownerId) {
    let removed = 0;
    for (const [key, raw] of backing.entries()) {
      if (raw?.ownerId === ownerId) {
        backing.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function clearAll() {
    backing.clear();
  }

  return {
    saveDraft,
    restoreDraft,
    clearScope,
    clearOwner,
    clearAll,
    sweepExpired,
    getStats: () => ({
      entryCount: backing.entries().length,
      totalBytes: totalBytes(),
      maxBytes,
      maxEntries,
      schemaVersion: OFFLINE_DRAFT_SCHEMA_VERSION,
      persistenceEnabled
    })
  };
}
