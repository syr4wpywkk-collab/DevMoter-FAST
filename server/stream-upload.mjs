import { chmod, open, rm } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";

function uploadSizeError(message, code, status) {
  return Object.assign(new Error(message), { status, statusCode: status, code });
}

/**
 * Stream a readable request body directly to a file on disk with a strict byte limit,
 * avoiding full-request in-memory buffering (Buffer.concat) or JSON base64 expansion.
 */
export async function streamRequestToFile(readable, {
  targetPath,
  maxBytes,
  mode = 0o600,
  allowEmpty = false
} = {}) {
  if (!targetPath) throw new Error("targetPath is required");
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error("maxBytes must be a positive number");

  let handle = null;
  let size = 0;
  try {
    handle = await open(targetPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, mode);
    for await (const chunk of readable) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) continue;
      size += buf.length;
      if (size > maxBytes) {
        throw uploadSizeError("Request body too large", "UPLOAD_TOO_LARGE", 413);
      }
      let offset = 0;
      while (offset < buf.length) {
        const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
        if (bytesWritten <= 0) throw new Error("Short write while saving upload");
        offset += bytesWritten;
      }
    }
    if (size === 0 && !allowEmpty) {
      throw uploadSizeError("Request body is empty", "EMPTY_UPLOAD", 400);
    }
    await handle.close();
    handle = null;
    await chmod(targetPath, mode).catch(() => {});
    return { path: targetPath, size };
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
      handle = null;
    }
    await rm(targetPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Read up to maxBytes from a file on disk into a single bounded Buffer.
 */
export async function readFileBytesBounded(filePath, maxBytes) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error("maxBytes must be a positive number");
  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Upload is not a regular file");
    if (info.size > maxBytes) {
      throw uploadSizeError("Request body too large", "UPLOAD_TOO_LARGE", 413);
    }
    const buffer = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return offset === buffer.length ? buffer : buffer.subarray(0, offset);
  } finally {
    await handle.close().catch(() => {});
  }
}
