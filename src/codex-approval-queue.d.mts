export interface CodexApprovalRequest {
  id: string | number;
  method: string;
  params: Record<string, any>;
}

export type CodexApprovalEntryState = "pending" | "submitting";

export interface CodexApprovalEntry {
  key: string;
  id: string | number;
  request: CodexApprovalRequest;
  safetyMessage: string;
  threadId: string | null;
  state: CodexApprovalEntryState;
  seq: number;
}

export interface CodexApprovalEnqueueResult {
  enqueued: boolean;
  reason: "enqueued" | "duplicate" | "already_resolved" | "invalid_id";
  entry: CodexApprovalEntry | null;
}

export interface CodexApprovalQueue {
  reserve(id: string | number | null | undefined): number | null;
  enqueue(
    request: CodexApprovalRequest,
    options?: { safetyMessage?: string; threadId?: string | null; seq?: number | null }
  ): CodexApprovalEnqueueResult;
  current(threadId?: string | null): CodexApprovalEntry | null;
  list(threadId?: string | null): CodexApprovalEntry[];
  count(threadId?: string | null): number;
  size(): number;
  get(id: string | number | null | undefined): CodexApprovalEntry | null;
  markSubmitting(id: string | number | null | undefined): boolean;
  markPending(id: string | number | null | undefined): boolean;
  resolve(id: string | number | null | undefined): boolean;
  resolveFromNotification(params: Record<string, any> | null | undefined, threadId?: string | null): boolean;
  clearThread(threadId: string | null): number;
  clear(): void;
}

export function normalizeApprovalRequestId(id: unknown): string | null;
export function extractResolvedRequestId(params: Record<string, any> | null | undefined): string | number | null;
export function createCodexApprovalQueue(options?: { maxResolvedHistory?: number }): CodexApprovalQueue;
