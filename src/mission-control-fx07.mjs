/**
 * FX07 Mission Control: telemetry normalization, owner-isolated bounded
 * read-only execution graph pagination, and bounded load-control queue.
 *
 * Pure ESM, zero unapproved dependencies (no Bree, Piscina, ECharts,
 * React Flow, Cytoscape, or Dagre).
 */

export const DEFAULT_GRAPH_LIMITS = Object.freeze({
  page: 1,
  pageSize: 100,
  maxNodes: 200,
  maxEdges: 500
});

export const DEFAULT_QUEUE_LIMITS = Object.freeze({
  maxConcurrency: 2,
  maxQueueSize: 32,
  timeoutMs: 10_000
});

function finiteOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonEmptyStringOrNull(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Normalize a CLI session record without ever coercing missing metrics to 0.
 *
 * @param {Record<string, unknown>} raw
 */
export function normalizeSessionTelemetry(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const status = nonEmptyStringOrNull(src.status) ?? "unknown";
  const progressRaw = finiteOrNull(src.progress);
  const progress = progressRaw === null ? null : Math.max(0, Math.min(100, progressRaw));

  return Object.freeze({
    id: nonEmptyStringOrNull(src.id) ?? "",
    ownerId: nonEmptyStringOrNull(src.ownerId) ?? null,
    status,
    progress,
    waitingForApproval: status === "waiting_for_approval" || src.waitingForApproval === true,
    failureReason: nonEmptyStringOrNull(src.failureReason ?? src.error),
    tokens: finiteOrNull(src.tokens),
    durationMs: finiteOrNull(src.durationMs),
    costUsd: finiteOrNull(src.costUsd)
  });
}

/**
 * Filter records to the given ownerId. Records missing ownerId or owned by
 * someone else are never returned.
 */
export function filterByOwner(items, ownerId) {
  const target = nonEmptyStringOrNull(ownerId);
  if (!target || !Array.isArray(items)) return [];
  return items.filter(item => item && typeof item === "object" && item.ownerId === target);
}

/**
 * Build a read-only, owner-isolated, bounded/paginated execution graph view.
 * Never includes permission/mutation action fields.
 *
 * @param {{ nodes?: Array<Record<string, unknown>>, edges?: Array<Record<string, unknown>> }} graph
 * @param {{ ownerId: string, page?: number, pageSize?: number, maxNodes?: number, maxEdges?: number }} options
 */
export function buildBoundedGraphPage(graph, options) {
  const ownerId = nonEmptyStringOrNull(options?.ownerId);
  if (!ownerId) {
    return Object.freeze({
      readOnly: true,
      nodes: [],
      edges: [],
      page: 1,
      pageSize: DEFAULT_GRAPH_LIMITS.pageSize,
      totalNodes: 0,
      totalEdges: 0,
      totalPages: 0,
      truncatedNodes: false,
      truncatedEdges: false,
      collapsedNodeCount: 0,
      collapsedEdgeCount: 0
    });
  }

  const maxNodes = Math.max(1, Number.isFinite(options?.maxNodes) ? Math.floor(options.maxNodes) : DEFAULT_GRAPH_LIMITS.maxNodes);
  const maxEdges = Math.max(0, Number.isFinite(options?.maxEdges) ? Math.floor(options.maxEdges) : DEFAULT_GRAPH_LIMITS.maxEdges);
  const requestedPageSize = Number.isFinite(options?.pageSize) ? Math.floor(options.pageSize) : DEFAULT_GRAPH_LIMITS.pageSize;
  const pageSize = Math.max(1, Math.min(requestedPageSize, maxNodes));
  const requestedPage = Number.isFinite(options?.page) ? Math.floor(options.page) : DEFAULT_GRAPH_LIMITS.page;

  const ownedNodes = filterByOwner(graph?.nodes ?? [], ownerId);
  const totalNodes = ownedNodes.length;
  const totalPages = totalNodes === 0 ? 0 : Math.ceil(totalNodes / pageSize);
  const page = totalPages === 0 ? 1 : Math.max(1, Math.min(requestedPage, totalPages));

  const start = (page - 1) * pageSize;
  const pageNodesRaw = ownedNodes.slice(start, start + pageSize);
  const pageNodeIds = new Set(pageNodesRaw.map(n => String(n.id ?? "")));

  const nodes = pageNodesRaw.map(n => Object.freeze({
    id: String(n.id ?? ""),
    label: nonEmptyStringOrNull(n.label) ?? String(n.id ?? ""),
    status: nonEmptyStringOrNull(n.status) ?? "unknown",
    ownerId,
    readOnly: true
  }));

  const ownedEdges = filterByOwner(graph?.edges ?? [], ownerId);
  const visibleEdgesAll = ownedEdges.filter(e =>
    pageNodeIds.has(String(e.source ?? "")) && pageNodeIds.has(String(e.target ?? ""))
  );
  const totalEdges = ownedEdges.length;
  const edges = visibleEdgesAll.slice(0, maxEdges).map(e => Object.freeze({
    id: String(e.id ?? `${e.source}->${e.target}`),
    source: String(e.source ?? ""),
    target: String(e.target ?? ""),
    ownerId,
    readOnly: true
  }));

  const collapsedNodeCount = Math.max(0, totalNodes - nodes.length);
  const collapsedEdgeCount = Math.max(0, totalEdges - edges.length);

  return Object.freeze({
    readOnly: true,
    nodes,
    edges,
    page,
    pageSize,
    totalNodes,
    totalEdges,
    totalPages,
    truncatedNodes: collapsedNodeCount > 0,
    truncatedEdges: visibleEdgesAll.length > maxEdges,
    collapsedNodeCount,
    collapsedEdgeCount
  });
}

/**
 * Bounded in-process task queue simulating load control, saturation rejection,
 * cancellation, timeout, worker error release, and restart/reset.
 */
export function createBoundedTaskQueue(options = {}) {
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? DEFAULT_QUEUE_LIMITS.maxConcurrency));
  const maxQueueSize = Math.max(0, Math.floor(options.maxQueueSize ?? DEFAULT_QUEUE_LIMITS.maxQueueSize));
  const defaultTimeoutMs = Math.max(10, Math.floor(options.timeoutMs ?? DEFAULT_QUEUE_LIMITS.timeoutMs));

  let active = 0;
  /** @type {Array<any>} */
  const pending = [];
  /** @type {Map<string, any>} */
  const running = new Map();

  function stats() {
    return Object.freeze({
      active,
      pending: pending.length,
      maxConcurrency,
      maxQueueSize
    });
  }

  function pump() {
    while (active < maxConcurrency && pending.length > 0) {
      const entry = pending.shift();
      if (!entry || entry.cancelled) continue;
      runEntry(entry);
    }
  }

  function release(entry) {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
    running.delete(entry.id);
    active = Math.max(0, active - 1);
    pump();
  }

  function runEntry(entry) {
    active += 1;
    running.set(entry.id, entry);
    const controller = new AbortController();
    entry.controller = controller;

    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      controller.abort();
      entry.resolve({
        ok: false,
        id: entry.id,
        code: "timeout",
        reason: `Task exceeded ${entry.timeoutMs}ms`,
        retryable: true
      });
      release(entry);
    }, entry.timeoutMs);

    Promise.resolve()
      .then(() => entry.fn(controller.signal))
      .then(
        value => {
          if (entry.settled) return;
          entry.resolve({ ok: true, id: entry.id, value });
          release(entry);
        },
        err => {
          if (entry.settled) return;
          entry.resolve({
            ok: false,
            id: entry.id,
            code: "worker_error",
            reason: err instanceof Error ? err.message : String(err),
            retryable: true
          });
          release(entry);
        }
      );
  }

  function enqueue(id, fn, taskOptions = {}) {
    if (pending.length >= maxQueueSize && active >= maxConcurrency) {
      return {
        accepted: false,
        code: "queue_full",
        reason: `Queue saturated (active=${active}/${maxConcurrency}, pending=${pending.length}/${maxQueueSize})`,
        retryable: true,
        promise: Promise.resolve({
          ok: false,
          id,
          code: "queue_full",
          reason: `Queue saturated (active=${active}/${maxConcurrency}, pending=${pending.length}/${maxQueueSize})`,
          retryable: true
        })
      };
    }

    const timeoutMs = Math.max(10, Math.floor(taskOptions.timeoutMs ?? defaultTimeoutMs));
    let resolve;
    const promise = new Promise(r => { resolve = r; });

    const entry = {
      id: String(id),
      fn,
      timeoutMs,
      signal: taskOptions.signal ?? null,
      onAbort: null,
      controller: null,
      timer: null,
      cancelled: false,
      settled: false,
      resolve
    };

    if (entry.signal) {
      if (entry.signal.aborted) {
        return {
          accepted: false,
          code: "cancelled",
          reason: "Task aborted before enqueue",
          retryable: true,
          promise: Promise.resolve({
            ok: false,
            id: entry.id,
            code: "cancelled",
            reason: "Task aborted before enqueue",
            retryable: true
          })
        };
      }
      entry.onAbort = () => cancel(entry.id);
      entry.signal.addEventListener("abort", entry.onAbort, { once: true });
    }

    pending.push(entry);
    pump();

    return { accepted: true, id: entry.id, promise };
  }

  function cancel(id) {
    const targetId = String(id);
    const pendingIdx = pending.findIndex(e => e.id === targetId);
    if (pendingIdx !== -1) {
      const [entry] = pending.splice(pendingIdx, 1);
      entry.cancelled = true;
      entry.settled = true;
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.resolve({
        ok: false,
        id: entry.id,
        code: "cancelled",
        reason: "Task cancelled while queued",
        retryable: true
      });
      return true;
    }

    const runningEntry = running.get(targetId);
    if (runningEntry && !runningEntry.settled) {
      runningEntry.controller?.abort();
      runningEntry.resolve({
        ok: false,
        id: runningEntry.id,
        code: "cancelled",
        reason: "Task cancelled while running",
        retryable: true
      });
      release(runningEntry);
      return true;
    }

    return false;
  }

  function reset() {
    while (pending.length > 0) {
      const entry = pending.shift();
      entry.cancelled = true;
      entry.settled = true;
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.resolve({
        ok: false,
        id: entry.id,
        code: "restarted",
        reason: "Queue reset",
        retryable: true
      });
    }
    for (const entry of Array.from(running.values())) {
      if (!entry.settled) {
        entry.controller?.abort();
        entry.resolve({
          ok: false,
          id: entry.id,
          code: "restarted",
          reason: "Queue reset",
          retryable: true
        });
        release(entry);
      }
    }
    active = 0;
  }

  return Object.freeze({ enqueue, cancel, reset, stats });
}
