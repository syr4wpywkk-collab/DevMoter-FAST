export declare const DEFAULT_GRAPH_LIMITS: Readonly<{
  page: number;
  pageSize: number;
  maxNodes: number;
  maxEdges: number;
}>;

export declare const DEFAULT_QUEUE_LIMITS: Readonly<{
  maxConcurrency: number;
  maxQueueSize: number;
  timeoutMs: number;
}>;

export type NormalizedSessionTelemetry = Readonly<{
  id: string;
  ownerId: string | null;
  status: string;
  progress: number | null;
  waitingForApproval: boolean;
  failureReason: string | null;
  tokens: number | null;
  durationMs: number | null;
  costUsd: number | null;
}>;

export declare function normalizeSessionTelemetry(raw: Record<string, unknown>): NormalizedSessionTelemetry;
export declare function filterByOwner<T extends Record<string, unknown>>(items: T[], ownerId: string): T[];

export type BoundedGraphPage = Readonly<{
  readOnly: true;
  nodes: ReadonlyArray<Readonly<{ id: string; label: string; status: string; ownerId: string; readOnly: true }>>;
  edges: ReadonlyArray<Readonly<{ id: string; source: string; target: string; ownerId: string; readOnly: true }>>;
  page: number;
  pageSize: number;
  totalNodes: number;
  totalEdges: number;
  totalPages: number;
  truncatedNodes: boolean;
  truncatedEdges: boolean;
  collapsedNodeCount: number;
  collapsedEdgeCount: number;
}>;

export declare function buildBoundedGraphPage(
  graph: { nodes?: Array<Record<string, unknown>>; edges?: Array<Record<string, unknown>> },
  options: { ownerId: string; page?: number; pageSize?: number; maxNodes?: number; maxEdges?: number }
): BoundedGraphPage;

export type TaskOutcome<T = unknown> =
  | { ok: true; id: string; value: T }
  | { ok: false; id: string; code: "queue_full" | "timeout" | "cancelled" | "worker_error" | "restarted"; reason: string; retryable: boolean };

export declare function createBoundedTaskQueue(options?: {
  maxConcurrency?: number;
  maxQueueSize?: number;
  timeoutMs?: number;
}): Readonly<{
  enqueue<T>(
    id: string,
    fn: (signal: AbortSignal) => T | Promise<T>,
    taskOptions?: { timeoutMs?: number; signal?: AbortSignal }
  ): { accepted: boolean; id?: string; code?: string; reason?: string; retryable?: boolean; promise: Promise<TaskOutcome<T>> };
  cancel(id: string): boolean;
  reset(): void;
  stats(): Readonly<{ active: number; pending: number; maxConcurrency: number; maxQueueSize: number }>;
}>;
