import { createHash } from "node:crypto";

function canonicalize(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
}

export function computePayloadDigest(payload) {
  return createHash("sha256").update(canonicalize(payload ?? null)).digest("hex");
}

export function createOperationRegistry({ ttlMs = 10 * 60 * 1000, maxEntries = 1000 } = {}) {
  const entries = new Map();
  const scopedEntries = new Map();

  function prune(now) {
    for (const [key, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(key);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
    for (const [key, record] of scopedEntries) {
      if (record.expiresAt <= now) scopedEntries.delete(key);
    }
    while (scopedEntries.size > maxEntries) {
      const oldest = scopedEntries.keys().next().value;
      if (oldest === undefined) break;
      scopedEntries.delete(oldest);
    }
  }

  return {
    claim(scope, id, now = Date.now()) {
      if (!id) return true;
      prune(now);
      const key = `${scope}:${id}`;
      if (entries.has(key)) return false;
      entries.set(key, now + ttlMs);
      prune(now);
      return true;
    },
    claimScoped({ ownerId, deviceId, projectId, scope = "mutation", operationId, payload = null, now = Date.now() } = {}) {
      if (!ownerId || !deviceId || !projectId) {
        return { ok: false, status: "invalid", reason: "missing_binding" };
      }
      const normalizedId = normalizeOperationId(operationId);
      if (!normalizedId) {
        return { ok: false, status: "invalid", reason: "invalid_operation_id" };
      }
      prune(now);
      const digest = computePayloadDigest(payload);
      const key = `${ownerId}:${deviceId}:${projectId}:${scope}:${normalizedId}`;
      const existing = scopedEntries.get(key);
      if (existing) {
        if (existing.digest !== digest) {
          return { ok: false, status: "conflict", reason: "payload_mismatch" };
        }
        return { ok: true, status: "duplicate", record: existing };
      }
      const record = { ownerId, deviceId, projectId, scope, operationId: normalizedId, digest, expiresAt: now + ttlMs };
      scopedEntries.set(key, record);
      prune(now);
      return { ok: true, status: "claimed", record };
    },
    size() {
      return entries.size;
    },
    scopedSize() {
      return scopedEntries.size;
    }
  };
}

export function normalizeOperationId(value, maxLength = 160) {
  if (Array.isArray(value)) value = value[0];
  if (typeof value !== "string") return "";
  if (value.length > maxLength) return null;
  return value;
}

export function verifyApprovalGrant(
  grant,
  { ownerId, deviceId, projectId, runId, contentDigest, now = Date.now(), usedGrantIds = null } = {}
) {
  if (!grant || typeof grant !== "object") {
    return { ok: false, reason: "missing_grant" };
  }
  if (typeof grant.grantId !== "string" || !grant.grantId) {
    return { ok: false, reason: "missing_grant_id" };
  }
  if (grant.cancelled) {
    return { ok: false, reason: "grant_cancelled" };
  }
  if (!Number.isFinite(grant.expiresAt) || grant.expiresAt <= now) {
    return { ok: false, reason: "grant_expired" };
  }
  if (grant.ownerId !== ownerId) {
    return { ok: false, reason: "owner_mismatch" };
  }
  if (grant.deviceId !== deviceId) {
    return { ok: false, reason: "device_mismatch" };
  }
  if (grant.projectId !== projectId) {
    return { ok: false, reason: "project_mismatch" };
  }
  if (grant.runId !== runId) {
    return { ok: false, reason: "run_mismatch" };
  }
  if (!contentDigest || grant.contentDigest !== contentDigest) {
    return { ok: false, reason: "content_digest_mismatch" };
  }
  if (grant.consumed || (usedGrantIds && usedGrantIds.has(grant.grantId))) {
    return { ok: false, reason: "grant_already_used" };
  }
  if (usedGrantIds) {
    usedGrantIds.add(grant.grantId);
  }
  return { ok: true, grantId: grant.grantId };
}
