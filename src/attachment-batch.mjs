/**
 * Per-item state management for multi-attachment uploads.
 * Keeps succeeded, failed, cancelled, and retrying items isolated so a single
 * failure never aborts or discards the rest of the batch.
 */

export function createAttachmentBatchItem({ id, file, kind }) {
  return {
    id,
    name: file.name,
    type: file.type || "",
    kind,
    size: file.size,
    uploadId: "",
    dataUrl: undefined,
    status: "pending",
    attempts: 0,
    error: undefined,
    file
  };
}

export function summarizeAttachmentBatch(items) {
  let pending = 0;
  let uploading = 0;
  let succeeded = 0;
  let failed = 0;
  let cancelled = 0;

  for (const item of items) {
    const status = item.status ?? (item.uploadId ? "succeeded" : "pending");
    if (status === "pending") pending += 1;
    else if (status === "uploading") uploading += 1;
    else if (status === "succeeded") succeeded += 1;
    else if (status === "failed") failed += 1;
    else if (status === "cancelled") cancelled += 1;
  }

  return {
    total: items.length,
    pending,
    uploading,
    succeeded,
    failed,
    cancelled,
    hasPartialFailure: succeeded > 0 && (failed > 0 || cancelled > 0)
  };
}

export function getSendableAttachments(items) {
  return items.filter(item => {
    if (!item.uploadId) return false;
    return !item.status || item.status === "succeeded";
  });
}

export function markAttachmentCancelled(item) {
  item.status = "cancelled";
  item.error = undefined;
  return item;
}

function isAbortError(error) {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error.name === "AbortError" || error.code === "ABORT_ERR")
  );
}

/**
 * Upload a single attachment item with status/attempt/abort tracking.
 */
export async function runAttachmentItem(item, uploader, options = {}) {
  const { signal, onUpdate, formatError } = options;
  if (signal?.aborted) {
    markAttachmentCancelled(item);
    onUpdate?.(item);
    return item;
  }

  item.status = "uploading";
  item.error = undefined;
  item.attempts = (item.attempts ?? 0) + 1;
  onUpdate?.(item);

  try {
    const result = await uploader(item, signal);
    if (signal?.aborted) {
      markAttachmentCancelled(item);
    } else {
      item.uploadId = String(result.uploadId || "");
      item.dataUrl = result.dataUrl;
      item.status = "succeeded";
      item.error = undefined;
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      markAttachmentCancelled(item);
    } else {
      item.status = "failed";
      item.error = formatError
        ? formatError(error)
        : (error instanceof Error ? error.message : String(error));
    }
  }

  onUpdate?.(item);
  return item;
}

/**
 * Run uploads for all items sequentially without short-circuiting on failure.
 */
export async function runAttachmentBatch(items, uploader, options = {}) {
  const { getSignal, onUpdate, formatError } = options;
  for (const item of items) {
    if (item.status === "succeeded" || item.status === "cancelled") continue;
    const signal = getSignal?.(item);
    await runAttachmentItem(item, uploader, { signal, onUpdate, formatError });
  }
  return summarizeAttachmentBatch(items);
}
