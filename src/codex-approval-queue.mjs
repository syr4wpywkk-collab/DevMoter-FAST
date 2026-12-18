const DEFAULT_MAX_RESOLVED_HISTORY = 200;

export function normalizeApprovalRequestId(id) {
  if (typeof id !== "string" && typeof id !== "number") return null;
  const key = String(id);
  return key.length > 0 ? key : null;
}

export function extractResolvedRequestId(params) {
  if (!params || typeof params !== "object") return null;
  const candidate = params.requestId ?? params.id ?? params.request_id ?? null;
  return normalizeApprovalRequestId(candidate) ? candidate : null;
}

export function createCodexApprovalQueue({ maxResolvedHistory = DEFAULT_MAX_RESOLVED_HISTORY } = {}) {
  const entries = new Map();
  const reservedSeq = new Map();
  const resolvedIds = new Set();
  const activeKeyByThread = new Map();
  let nextSeq = 0;

  function threadBucket(threadId) {
    return threadId ? String(threadId) : "*";
  }

  function matchesThread(entry, threadId) {
    if (!threadId) return true;
    return entry.threadId === null || entry.threadId === String(threadId);
  }

  function recordResolved(key) {
    resolvedIds.delete(key);
    resolvedIds.add(key);
    while (resolvedIds.size > maxResolvedHistory) {
      const oldest = resolvedIds.values().next().value;
      if (oldest === undefined) break;
      resolvedIds.delete(oldest);
    }
  }

  function clearActiveKey(key) {
    for (const [bucket, activeKey] of activeKeyByThread.entries()) {
      if (activeKey === key) activeKeyByThread.delete(bucket);
    }
  }

  function reserve(id) {
    const key = normalizeApprovalRequestId(id);
    if (!key) return null;
    if (resolvedIds.has(key)) return null;
    const existing = entries.get(key);
    if (existing) return existing.seq;
    if (reservedSeq.has(key)) return reservedSeq.get(key);
    const seq = ++nextSeq;
    reservedSeq.set(key, seq);
    return seq;
  }

  function enqueue(request, { safetyMessage = "", threadId = null, seq = null } = {}) {
    const key = normalizeApprovalRequestId(request?.id);
    if (!key) {
      return { enqueued: false, reason: "invalid_id", entry: null };
    }
    if (resolvedIds.has(key)) {
      reservedSeq.delete(key);
      return { enqueued: false, reason: "already_resolved", entry: null };
    }

    const normalizedThreadId = threadId ? String(threadId) : null;
    const normalizedSafety = String(safetyMessage || "");
    const existing = entries.get(key);
    if (existing) {
      if (normalizedSafety && !existing.safetyMessage) {
        existing.safetyMessage = normalizedSafety;
      }
      if (normalizedThreadId && !existing.threadId) {
        existing.threadId = normalizedThreadId;
      }
      return { enqueued: false, reason: "duplicate", entry: existing };
    }

    const entrySeq = Number.isInteger(seq) && seq > 0
      ? seq
      : (reservedSeq.get(key) ?? ++nextSeq);
    reservedSeq.delete(key);
    if (entrySeq > nextSeq) nextSeq = entrySeq;

    const entry = {
      key,
      id: request.id,
      request,
      safetyMessage: normalizedSafety,
      threadId: normalizedThreadId,
      state: "pending",
      seq: entrySeq
    };
    entries.set(key, entry);
    return { enqueued: true, reason: "enqueued", entry };
  }

  function current(threadId = null) {
    const bucket = threadBucket(threadId);
    const stickyKey = activeKeyByThread.get(bucket);
    if (stickyKey) {
      const sticky = entries.get(stickyKey);
      if (sticky && matchesThread(sticky, threadId)) return sticky;
      activeKeyByThread.delete(bucket);
    }

    let best = null;
    for (const entry of entries.values()) {
      if (!matchesThread(entry, threadId)) continue;
      if (!best || entry.seq < best.seq) best = entry;
    }
    if (best) activeKeyByThread.set(bucket, best.key);
    return best;
  }

  function list(threadId = null) {
    const active = current(threadId);
    const matched = [];
    for (const entry of entries.values()) {
      if (matchesThread(entry, threadId)) matched.push(entry);
    }
    matched.sort((a, b) => {
      if (active && a.key === active.key) return -1;
      if (active && b.key === active.key) return 1;
      return a.seq - b.seq;
    });
    return matched;
  }

  function count(threadId = null) {
    let total = 0;
    for (const entry of entries.values()) {
      if (matchesThread(entry, threadId)) total += 1;
    }
    return total;
  }

  function get(id) {
    const key = normalizeApprovalRequestId(id);
    if (!key) return null;
    return entries.get(key) ?? null;
  }

  function markSubmitting(id) {
    const entry = get(id);
    if (!entry || entry.state !== "pending") return false;
    entry.state = "submitting";
    return true;
  }

  function markPending(id) {
    const entry = get(id);
    if (!entry) return false;
    entry.state = "pending";
    return true;
  }

  function resolve(id) {
    const key = normalizeApprovalRequestId(id);
    if (!key) return false;
    reservedSeq.delete(key);
    recordResolved(key);
    const existed = entries.delete(key);
    if (existed) clearActiveKey(key);
    return existed;
  }

  function resolveFromNotification(params, threadId = null) {
    const resolvedId = extractResolvedRequestId(params);
    if (resolvedId !== null) {
      return resolve(resolvedId);
    }
    if (count(threadId) === 1) {
      const only = current(threadId);
      if (only) return resolve(only.id);
    }
    return false;
  }

  function clearThread(threadId) {
    const target = threadId ? String(threadId) : null;
    let removed = 0;
    for (const [key, entry] of entries.entries()) {
      if (target === null ? entry.threadId === null : entry.threadId === target) {
        entries.delete(key);
        clearActiveKey(key);
        removed += 1;
      }
    }
    activeKeyByThread.delete(threadBucket(target));
    return removed;
  }

  function clear() {
    entries.clear();
    reservedSeq.clear();
    resolvedIds.clear();
    activeKeyByThread.clear();
  }

  return {
    reserve,
    enqueue,
    current,
    list,
    count,
    size: () => entries.size,
    get,
    markSubmitting,
    markPending,
    resolve,
    resolveFromNotification,
    clearThread,
    clear
  };
}
