export type AttachmentUploadStatus =
  | "pending"
  | "uploading"
  | "succeeded"
  | "failed"
  | "cancelled";

export type AttachmentBatchItem = {
  id: string;
  name: string;
  type: string;
  kind: "image" | "file";
  size: number;
  uploadId?: string;
  dataUrl?: string;
  status?: AttachmentUploadStatus;
  attempts?: number;
  error?: string;
  file?: File;
};

export type AttachmentBatchSummary = {
  total: number;
  pending: number;
  uploading: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  hasPartialFailure: boolean;
};

export function createAttachmentBatchItem(input: {
  id: string;
  file: File;
  kind: "image" | "file";
}): AttachmentBatchItem & { status: "pending"; attempts: number; file: File };

export function summarizeAttachmentBatch(
  items: AttachmentBatchItem[]
): AttachmentBatchSummary;

export function getSendableAttachments<T extends AttachmentBatchItem>(
  items: T[]
): T[];

export function markAttachmentCancelled<T extends AttachmentBatchItem>(
  item: T
): T;

export function runAttachmentItem<T extends AttachmentBatchItem>(
  item: T,
  uploader: (
    item: T,
    signal?: AbortSignal
  ) => Promise<{ uploadId: string; dataUrl?: string }>,
  options?: {
    signal?: AbortSignal;
    onUpdate?: (item: T) => void;
    formatError?: (error: unknown) => string;
  }
): Promise<T>;

export function runAttachmentBatch<T extends AttachmentBatchItem>(
  items: T[],
  uploader: (
    item: T,
    signal?: AbortSignal
  ) => Promise<{ uploadId: string; dataUrl?: string }>,
  options?: {
    getSignal?: (item: T) => AbortSignal | undefined;
    onUpdate?: (item: T) => void;
    formatError?: (error: unknown) => string;
  }
): Promise<AttachmentBatchSummary>;
