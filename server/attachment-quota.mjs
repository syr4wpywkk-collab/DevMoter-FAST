import { randomUUID } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export const MANAGED_UPLOAD_FILENAME_PATTERN =
  /^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-.+$/i;

export const DEFAULT_ATTACHMENT_QUOTA = Object.freeze({
  ttlMs: 60 * 60 * 1000,
  inUseGraceMs: 15 * 60 * 1000,
  maxGlobalBytes: 256 * 1024 * 1024,
  maxGlobalCount: 200,
  maxPrincipalBytes: 64 * 1024 * 1024,
  maxPrincipalCount: 40,
  maxFileBytes: 15 * 1024 * 1024,
  maxConcurrent: 4,
  maxConcurrentPerPrincipal: 2,
  maxAttachmentsPerTurn: 10,
  maxAttachmentBytesPerTurn: 30 * 1024 * 1024,
  sweepIntervalMs: 5 * 60 * 1000
});

function parseBoundedInt(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

export function readAttachmentQuotaConfig(env = process.env) {
  const ttlMs = parseBoundedInt(env.DEVMOTER_UPLOAD_TTL_MS, DEFAULT_ATTACHMENT_QUOTA.ttlMs, {
    min: 50,
    max: 7 * 24 * 60 * 60 * 1000
  });
  const inUseGraceMs = parseBoundedInt(
    env.DEVMOTER_UPLOAD_IN_USE_GRACE_MS,
    Math.min(DEFAULT_ATTACHMENT_QUOTA.inUseGraceMs, ttlMs),
    { min: 50, max: 24 * 60 * 60 * 1000 }
  );
  const maxFileBytes = parseBoundedInt(env.DEVMOTER_UPLOAD_MAX_FILE_BYTES, DEFAULT_ATTACHMENT_QUOTA.maxFileBytes, {
    min: 1024,
    max: 100 * 1024 * 1024
  });
  const maxPrincipalBytes = parseBoundedInt(
    env.DEVMOTER_UPLOAD_MAX_PRINCIPAL_BYTES,
    DEFAULT_ATTACHMENT_QUOTA.maxPrincipalBytes,
    { min: 1024, max: 4 * 1024 * 1024 * 1024 }
  );
  const maxGlobalBytes = parseBoundedInt(
    env.DEVMOTER_UPLOAD_MAX_GLOBAL_BYTES,
    Math.max(DEFAULT_ATTACHMENT_QUOTA.maxGlobalBytes, maxPrincipalBytes),
    { min: 1024, max: 16 * 1024 * 1024 * 1024 }
  );
  const maxPrincipalCount = parseBoundedInt(
    env.DEVMOTER_UPLOAD_MAX_PRINCIPAL_COUNT,
    DEFAULT_ATTACHMENT_QUOTA.maxPrincipalCount,
    { min: 1, max: 10_000 }
  );
  const maxGlobalCount = parseBoundedInt(
    env.DEVMOTER_UPLOAD_MAX_GLOBAL_COUNT,
    Math.max(DEFAULT_ATTACHMENT_QUOTA.maxGlobalCount, maxPrincipalCount),
    { min: 1, max: 50_000 }
  );
  const maxConcurrentPerPrincipal = parseBoundedInt(
    env.DEVMOTER_UPLOAD_MAX_CONCURRENT_PER_PRINCIPAL,
    DEFAULT_ATTACHMENT_QUOTA.maxConcurrentPerPrincipal,
    { min: 1, max: 64 }
  );
  const maxConcurrent = parseBoundedInt(
    env.DEVMOTER_UPLOAD_MAX_CONCURRENT,
    Math.max(DEFAULT_ATTACHMENT_QUOTA.maxConcurrent, maxConcurrentPerPrincipal),
    { min: 1, max: 128 }
  );
  const maxAttachmentsPerTurn = parseBoundedInt(
    env.DEVMOTER_CODEX_MAX_ATTACHMENTS_PER_TURN,
    DEFAULT_ATTACHMENT_QUOTA.maxAttachmentsPerTurn,
    { min: 1, max: 100 }
  );
  const maxAttachmentBytesPerTurn = parseBoundedInt(
    env.DEVMOTER_CODEX_MAX_ATTACHMENT_BYTES_PER_TURN,
    DEFAULT_ATTACHMENT_QUOTA.maxAttachmentBytesPerTurn,
    { min: 1024, max: 512 * 1024 * 1024 }
  );
  const sweepIntervalMs = parseBoundedInt(
    env.DEVMOTER_UPLOAD_SWEEP_INTERVAL_MS,
    DEFAULT_ATTACHMENT_QUOTA.sweepIntervalMs,
    { min: 100, max: 24 * 60 * 60 * 1000 }
  );
  const orphanGraceMs = parseBoundedInt(env.DEVMOTER_UPLOAD_ORPHAN_GRACE_MS, ttlMs, {
    min: 50,
    max: 7 * 24 * 60 * 60 * 1000
  });

  return {
    ttlMs,
    inUseGraceMs,
    maxFileBytes,
    maxPrincipalBytes,
    maxGlobalBytes,
    maxPrincipalCount,
    maxGlobalCount,
    maxConcurrent,
    maxConcurrentPerPrincipal,
    maxAttachmentsPerTurn,
    maxAttachmentBytesPerTurn,
    sweepIntervalMs,
    orphanGraceMs
  };
}

function quotaError(message, { status = 400, code = "ATTACHMENT_QUOTA_ERROR", retryAfterSec = null } = {}) {
  const error = new Error(message);
  error.status = status;
  error.statusCode = status;
  error.code = code;
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    error.retryAfterSec = retryAfterSec;
  }
  return error;
}

function normalizePrincipal(value) {
  const cleaned = String(value || "").trim().slice(0, 160);
  return cleaned || "anonymous";
}

export function resolveAttachmentPrincipal(
  req,
  { ownerSession = null, ssoSession = null, basicAuthenticated = false, basicUsername = "owner" } = {}
) {
  if (req?.devmoterAttachmentPrincipal) {
    return normalizePrincipal(req.devmoterAttachmentPrincipal);
  }
  const resolvedOwnerSession = ownerSession || req?.devmoterOwnerSession || null;
  if (resolvedOwnerSession?.ownerId) {
    return normalizePrincipal(`owner:${resolvedOwnerSession.ownerId}`);
  }
  if (resolvedOwnerSession?.id) {
    return normalizePrincipal(`session:${resolvedOwnerSession.id}`);
  }
  const resolvedSso = ssoSession || req?.devmoterSsoSession || null;
  if (resolvedSso?.sub || resolvedSso?.email || resolvedSso?.id) {
    return normalizePrincipal(`sso:${resolvedSso.sub || resolvedSso.email || resolvedSso.id}`);
  }
  if (basicAuthenticated || req?.basicAuthStatus === "ok") {
    return normalizePrincipal(`basic:${basicUsername || "owner"}`);
  }
  return "anonymous";
}

function isInsideDirectory(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const rel = relative(resolve(rootDir), resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

export function createUploadConcurrencyLimiter({
  maxConcurrent = DEFAULT_ATTACHMENT_QUOTA.maxConcurrent,
  maxConcurrentPerPrincipal = DEFAULT_ATTACHMENT_QUOTA.maxConcurrentPerPrincipal
} = {}) {
  const limitGlobal = Math.max(1, Number(maxConcurrent) || DEFAULT_ATTACHMENT_QUOTA.maxConcurrent);
  const limitPrincipal = Math.max(
    1,
    Math.min(limitGlobal, Number(maxConcurrentPerPrincipal) || DEFAULT_ATTACHMENT_QUOTA.maxConcurrentPerPrincipal)
  );
  let active = 0;
  const activeByPrincipal = new Map();

  function acquire(principalInput) {
    const principal = normalizePrincipal(principalInput);
    const principalActive = activeByPrincipal.get(principal) || 0;
    if (principalActive >= limitPrincipal) {
      return {
        allowed: false,
        scope: "principal",
        status: 429,
        code: "ATTACHMENT_UPLOAD_CONCURRENCY_LIMIT",
        retryAfterSec: 1,
        error: "Too many concurrent uploads for this session"
      };
    }
    if (active >= limitGlobal) {
      return {
        allowed: false,
        scope: "global",
        status: 429,
        code: "ATTACHMENT_UPLOAD_CONCURRENCY_LIMIT",
        retryAfterSec: 1,
        error: "Too many concurrent attachment uploads"
      };
    }

    active += 1;
    activeByPrincipal.set(principal, principalActive + 1);
    let released = false;

    return {
      allowed: true,
      release() {
        if (released) return;
        released = true;
        active = Math.max(0, active - 1);
        const current = activeByPrincipal.get(principal) || 0;
        if (current <= 1) activeByPrincipal.delete(principal);
        else activeByPrincipal.set(principal, current - 1);
      }
    };
  }

  function stats(principalInput) {
    const principal = principalInput ? normalizePrincipal(principalInput) : null;
    return {
      active,
      maxConcurrent: limitGlobal,
      maxConcurrentPerPrincipal: limitPrincipal,
      ...(principal ? { principalActive: activeByPrincipal.get(principal) || 0 } : {})
    };
  }

  return { acquire, stats };
}

export function createAttachmentQuotaManager({
  uploadDir = null,
  ttlMs = DEFAULT_ATTACHMENT_QUOTA.ttlMs,
  inUseGraceMs = DEFAULT_ATTACHMENT_QUOTA.inUseGraceMs,
  maxGlobalBytes = DEFAULT_ATTACHMENT_QUOTA.maxGlobalBytes,
  maxGlobalCount = DEFAULT_ATTACHMENT_QUOTA.maxGlobalCount,
  maxPrincipalBytes = DEFAULT_ATTACHMENT_QUOTA.maxPrincipalBytes,
  maxPrincipalCount = DEFAULT_ATTACHMENT_QUOTA.maxPrincipalCount,
  maxFileBytes = DEFAULT_ATTACHMENT_QUOTA.maxFileBytes,
  maxAttachmentsPerTurn = DEFAULT_ATTACHMENT_QUOTA.maxAttachmentsPerTurn,
  maxAttachmentBytesPerTurn = DEFAULT_ATTACHMENT_QUOTA.maxAttachmentBytesPerTurn,
  sweepIntervalMs = DEFAULT_ATTACHMENT_QUOTA.sweepIntervalMs,
  orphanGraceMs = ttlMs,
  orphanNamePattern = MANAGED_UPLOAD_FILENAME_PATTERN,
  now = () => Date.now()
} = {}) {
  const entries = new Map();
  const reservations = new Map();
  const sessionLeases = new Map();
  let sweepTimer = null;

  function isEntryExpired(entry, currentTime) {
    if (!entry) return true;
    if (entry.inUseCount > 0) return false;
    const effectiveExpiry = Math.max(entry.expiresAt, entry.pinnedUntil || 0);
    return currentTime > effectiveExpiry;
  }

  async function unlinkSafe(filePath) {
    if (!filePath || !uploadDir) return false;
    if (!isInsideDirectory(uploadDir, filePath)) return false;
    try {
      await rm(filePath, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  function collectExpired(currentTime = now()) {
    const expired = [];
    for (const [id, entry] of entries) {
      if (isEntryExpired(entry, currentTime)) {
        entries.delete(id);
        expired.push(entry);
      }
    }
    return expired;
  }

  async function sweep({ includeOrphans = false } = {}) {
    const currentTime = now();
    const expired = collectExpired(currentTime);
    let removedBytes = 0;

    for (const entry of expired) {
      removedBytes += entry.size;
      await unlinkSafe(entry.path);
    }

    let removedOrphans = 0;
    if (includeOrphans && uploadDir) {
      const trackedPaths = new Set();
      for (const entry of entries.values()) {
        if (entry.path) trackedPaths.add(resolve(entry.path));
      }

      let dirEntries = [];
      try {
        dirEntries = await readdir(uploadDir, { withFileTypes: true });
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }

      for (const dirent of dirEntries) {
        if (!dirent.isFile()) continue;
        if (orphanNamePattern && !orphanNamePattern.test(dirent.name)) continue;
        const fullPath = resolve(join(uploadDir, dirent.name));
        if (trackedPaths.has(fullPath)) continue;
        try {
          const info = await stat(fullPath);
          if (!info.isFile()) continue;
          if (currentTime - info.mtimeMs <= orphanGraceMs) continue;
          if (await unlinkSafe(fullPath)) {
            removedOrphans += 1;
            removedBytes += info.size;
          }
        } catch {
          // Ignore files removed concurrently.
        }
      }
    }

    return {
      removedEntries: expired.length,
      removedOrphans,
      removedBytes
    };
  }

  function computeUsage(principal) {
    let globalBytes = 0;
    let globalCount = 0;
    let principalBytes = 0;
    let principalCount = 0;

    for (const entry of entries.values()) {
      globalBytes += entry.size;
      globalCount += 1;
      if (entry.principal === principal) {
        principalBytes += entry.size;
        principalCount += 1;
      }
    }

    for (const reservation of reservations.values()) {
      globalBytes += reservation.bytes;
      globalCount += 1;
      if (reservation.principal === principal) {
        principalBytes += reservation.bytes;
        principalCount += 1;
      }
    }

    return { globalBytes, globalCount, principalBytes, principalCount };
  }

  async function reserve({ principal: principalInput, bytes }) {
    await sweep();
    const principal = normalizePrincipal(principalInput);
    const size = Number(bytes);
    if (!Number.isFinite(size) || size <= 0) {
      throw quotaError("Attachment payload is empty", {
        status: 400,
        code: "ATTACHMENT_EMPTY"
      });
    }
    if (size > maxFileBytes) {
      throw quotaError(`Attachment exceeds single-file limit (${maxFileBytes} bytes)`, {
        status: 413,
        code: "ATTACHMENT_FILE_TOO_LARGE"
      });
    }

    const usage = computeUsage(principal);
    if (usage.principalCount + 1 > maxPrincipalCount) {
      throw quotaError("Attachment count quota exceeded for this session", {
        status: 429,
        code: "ATTACHMENT_PRINCIPAL_COUNT_LIMIT",
        retryAfterSec: 1
      });
    }
    if (usage.principalBytes + size > maxPrincipalBytes) {
      throw quotaError("Attachment storage quota exceeded for this session", {
        status: 413,
        code: "ATTACHMENT_PRINCIPAL_QUOTA_EXCEEDED"
      });
    }
    if (usage.globalCount + 1 > maxGlobalCount) {
      throw quotaError("Global attachment count limit reached", {
        status: 429,
        code: "ATTACHMENT_GLOBAL_COUNT_LIMIT",
        retryAfterSec: 1
      });
    }
    if (usage.globalBytes + size > maxGlobalBytes) {
      throw quotaError("Global attachment storage quota exceeded", {
        status: 413,
        code: "ATTACHMENT_GLOBAL_QUOTA_EXCEEDED"
      });
    }

    const reservationId = randomUUID();
    const reservation = { id: reservationId, principal, bytes: size };
    reservations.set(reservationId, reservation);
    return reservation;
  }

  function abort(reservation) {
    if (!reservation?.id) return;
    reservations.delete(reservation.id);
  }

  function commit(reservation, metadata = {}) {
    if (reservation?.id) reservations.delete(reservation.id);
    const currentTime = now();
    const id = metadata.id ? String(metadata.id) : randomUUID();
    const size = Math.max(0, Number(metadata.size ?? reservation?.bytes ?? 0));
    const principal = normalizePrincipal(metadata.principal ?? reservation?.principal);
    const entry = {
      id,
      path: metadata.path ? String(metadata.path) : "",
      name: metadata.name ? String(metadata.name) : "attachment",
      type: metadata.type ? String(metadata.type) : "application/octet-stream",
      size,
      principal,
      createdAt: currentTime,
      lastAccessedAt: currentTime,
      expiresAt: currentTime + ttlMs,
      pinnedUntil: 0,
      inUseCount: 0
    };
    entries.set(id, entry);
    return id;
  }

  function get(idValue) {
    const id = String(idValue || "");
    const entry = entries.get(id);
    if (!entry) {
      throw quotaError("Upload id is unavailable or expired", {
        status: 400,
        code: "ATTACHMENT_EXPIRED"
      });
    }
    const currentTime = now();
    if (isEntryExpired(entry, currentTime)) {
      entries.delete(id);
      void unlinkSafe(entry.path);
      throw quotaError("Upload id is unavailable or expired", {
        status: 400,
        code: "ATTACHMENT_EXPIRED"
      });
    }
    entry.lastAccessedAt = currentTime;
    entry.expiresAt = Math.max(entry.expiresAt, currentTime + inUseGraceMs);
    return { ...entry };
  }

  function acquireUse(idValue) {
    const id = String(idValue || "");
    const entry = entries.get(id);
    if (!entry) {
      throw quotaError("Upload id is unavailable or expired", {
        status: 400,
        code: "ATTACHMENT_EXPIRED"
      });
    }
    const currentTime = now();
    if (isEntryExpired(entry, currentTime)) {
      entries.delete(id);
      void unlinkSafe(entry.path);
      throw quotaError("Upload id is unavailable or expired", {
        status: 400,
        code: "ATTACHMENT_EXPIRED"
      });
    }
    entry.inUseCount += 1;
    entry.lastAccessedAt = currentTime;
    entry.expiresAt = Math.max(entry.expiresAt, currentTime + inUseGraceMs);
    let released = false;
    return {
      entry: { ...entry },
      release() {
        if (released) return;
        released = true;
        const activeEntry = entries.get(id);
        if (!activeEntry) return;
        activeEntry.inUseCount = Math.max(0, activeEntry.inUseCount - 1);
        const releaseTime = now();
        activeEntry.lastAccessedAt = releaseTime;
        activeEntry.pinnedUntil = Math.max(activeEntry.pinnedUntil || 0, releaseTime + inUseGraceMs);
      }
    };
  }

  function validateTurnAttachments(uploadIds = []) {
    const ids = Array.isArray(uploadIds) ? uploadIds.map(value => String(value || "")).filter(Boolean) : [];
    if (ids.length > maxAttachmentsPerTurn) {
      throw quotaError(`Too many attachments in a single message (max ${maxAttachmentsPerTurn})`, {
        status: 413,
        code: "ATTACHMENT_TURN_COUNT_LIMIT"
      });
    }
    const seen = new Set();
    let totalBytes = 0;
    const resolved = [];
    for (const id of ids) {
      const entry = get(id);
      resolved.push(entry);
      if (!seen.has(id)) {
        seen.add(id);
        totalBytes += entry.size;
      }
    }
    if (totalBytes > maxAttachmentBytesPerTurn) {
      throw quotaError(
        `Total attachment size in a single message exceeds limit (${maxAttachmentBytesPerTurn} bytes)`,
        {
          status: 413,
          code: "ATTACHMENT_TURN_BYTES_LIMIT"
        }
      );
    }
    return resolved;
  }

  async function withInUse(uploadIds, fn) {
    const uniqueIds = [...new Set((Array.isArray(uploadIds) ? uploadIds : []).map(value => String(value || "")).filter(Boolean))];
    const leases = [];
    try {
      for (const id of uniqueIds) {
        leases.push(acquireUse(id));
      }
      return await fn();
    } finally {
      for (const lease of leases) {
        lease.release();
      }
    }
  }

  function holdSessionLeases(sessionKey, uploadIds, { maxHoldMs = Math.max(ttlMs, inUseGraceMs) * 2 } = {}) {
    const key = String(sessionKey || "").trim();
    const uniqueIds = [...new Set((Array.isArray(uploadIds) ? uploadIds : []).map(value => String(value || "")).filter(Boolean))];
    if (!key || !uniqueIds.length) return () => {};

    const acquired = [];
    for (const id of uniqueIds) {
      try {
        acquired.push(acquireUse(id));
      } catch {
        // Ignore already-removed IDs.
      }
    }
    if (!acquired.length) return () => {};

    let group = sessionLeases.get(key);
    if (!group) {
      group = new Set();
      sessionLeases.set(key, group);
    }

    let released = false;
    const record = {
      timer: null,
      release() {
        if (released) return;
        released = true;
        if (record.timer) {
          clearTimeout(record.timer);
          record.timer = null;
        }
        group.delete(record);
        if (group.size === 0) sessionLeases.delete(key);
        for (const lease of acquired) lease.release();
      }
    };

    if (Number.isFinite(maxHoldMs) && maxHoldMs > 0) {
      record.timer = setTimeout(() => {
        record.release();
      }, maxHoldMs);
      if (typeof record.timer.unref === "function") record.timer.unref();
    }

    group.add(record);
    return () => record.release();
  }

  function releaseSessionLeases(sessionKey) {
    const key = String(sessionKey || "").trim();
    if (!key) return 0;
    const group = sessionLeases.get(key);
    if (!group) return 0;
    const records = [...group];
    for (const record of records) record.release();
    return records.length;
  }

  function releaseSessionLeasesByPrefix(prefix) {
    const normalized = String(prefix || "");
    if (!normalized) return 0;
    let count = 0;
    for (const key of [...sessionLeases.keys()]) {
      if (key.startsWith(normalized)) {
        count += releaseSessionLeases(key);
      }
    }
    return count;
  }

  async function remove(idValue) {
    const id = String(idValue || "");
    const entry = entries.get(id);
    if (!entry) return false;
    entries.delete(id);
    await unlinkSafe(entry.path);
    return true;
  }

  function stats(principalInput) {
    const principal = principalInput ? normalizePrincipal(principalInput) : null;
    const usage = computeUsage(principal || "");
    let inUseEntries = 0;
    for (const entry of entries.values()) {
      if (entry.inUseCount > 0) inUseEntries += 1;
    }
    return {
      globalBytes: usage.globalBytes,
      globalCount: usage.globalCount,
      maxGlobalBytes,
      maxGlobalCount,
      maxPrincipalBytes,
      maxPrincipalCount,
      maxFileBytes,
      maxAttachmentsPerTurn,
      maxAttachmentBytesPerTurn,
      ttlMs,
      inUseEntries,
      ...(principal ? {
        principal,
        principalBytes: usage.principalBytes,
        principalCount: usage.principalCount
      } : {})
    };
  }

  function startPeriodicSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
      void sweep({ includeOrphans: true }).catch(() => {});
    }, sweepIntervalMs);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  }

  function stopPeriodicSweep() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    for (const key of [...sessionLeases.keys()]) {
      releaseSessionLeases(key);
    }
  }

  return {
    reserve,
    abort,
    commit,
    get,
    acquireUse,
    validateTurnAttachments,
    withInUse,
    holdSessionLeases,
    releaseSessionLeases,
    releaseSessionLeasesByPrefix,
    remove,
    sweep,
    stats,
    startPeriodicSweep,
    stopPeriodicSweep
  };
}
