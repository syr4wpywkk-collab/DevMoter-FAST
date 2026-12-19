export const DEFAULT_INLINE_IMAGE_MAX_BYTES = 16 * 1024;
export const DEFAULT_SSE_EVENT_MAX_BYTES = 1024 * 1024;
export const DEFAULT_HISTORY_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024;
const MAX_SANITIZE_DEPTH = 32;

const DATA_IMAGE_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=_-]+)$/i;
const INLINE_DATA_IMAGE_URL_RE = /data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=_-]{256,})/gi;

function estimateBase64Bytes(base64) {
  const len = base64.length;
  if (len === 0) return 0;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function makePlaceholder({ mime, bytes, attachmentId = null }) {
  if (attachmentId) {
    return `[image attachment:${attachmentId} (${mime}, ${bytes} bytes)]`;
  }
  return `[inline image omitted: ${mime}, ${bytes} bytes]`;
}

function sanitizeString(value, { maxImageBytes, resolveAttachmentId }) {
  if (value.length < 256 || !value.includes("data:image/")) {
    return { value, replaced: false };
  }

  const exact = DATA_IMAGE_URL_RE.exec(value.trim());
  if (exact) {
    const mime = exact[1].toLowerCase();
    const bytes = estimateBase64Bytes(exact[2]);
    if (bytes > maxImageBytes) {
      const attachmentId = typeof resolveAttachmentId === "function"
        ? resolveAttachmentId({ mime, bytes, dataUrl: value })
        : null;
      return {
        value: makePlaceholder({ mime, bytes, attachmentId }),
        replaced: true
      };
    }
    return { value, replaced: false };
  }

  let replaced = false;
  const next = value.replace(INLINE_DATA_IMAGE_URL_RE, (match, mimeRaw, b64) => {
    const mime = String(mimeRaw || "image/unknown").toLowerCase();
    const bytes = estimateBase64Bytes(b64);
    if (bytes <= maxImageBytes) return match;
    replaced = true;
    const attachmentId = typeof resolveAttachmentId === "function"
      ? resolveAttachmentId({ mime, bytes, dataUrl: match })
      : null;
    return makePlaceholder({ mime, bytes, attachmentId });
  });

  return { value: next, replaced };
}

function isStructuredImageBase64Object(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const mime = typeof obj.mimeType === "string"
    ? obj.mimeType
    : typeof obj.mime === "string"
      ? obj.mime
      : typeof obj.media_type === "string"
        ? obj.media_type
        : "";
  if (!mime.toLowerCase().startsWith("image/")) return false;
  return typeof obj.data === "string" && obj.data.length >= 256;
}

export function sanitizeInlineImages(
  value,
  {
    maxImageBytes = DEFAULT_INLINE_IMAGE_MAX_BYTES,
    maxDepth = MAX_SANITIZE_DEPTH,
    resolveAttachmentId = null
  } = {}
) {
  let replacedCount = 0;
  const seen = new WeakSet();

  const walk = (node, depth) => {
    if (node === null || node === undefined) return node;
    if (typeof node === "string") {
      const res = sanitizeString(node, { maxImageBytes, resolveAttachmentId });
      if (res.replaced) replacedCount += 1;
      return res.value;
    }
    if (typeof node !== "object") return node;
    if (depth >= maxDepth) return "[Truncated: max depth exceeded]";
    if (seen.has(node)) return "[Circular]";
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map(item => walk(item, depth + 1));
    }

    if (isStructuredImageBase64Object(node)) {
      const mime = String(node.mimeType || node.mime || node.media_type).toLowerCase();
      const bytes = estimateBase64Bytes(node.data);
      if (bytes > maxImageBytes) {
        replacedCount += 1;
        const attachmentId = typeof resolveAttachmentId === "function"
          ? resolveAttachmentId({ mime, bytes, base64: node.data })
          : null;
        const next = { ...node };
        delete next.data;
        next.dataOmitted = true;
        next.omittedBytes = bytes;
        if (attachmentId) next.attachmentId = attachmentId;
        next.placeholder = makePlaceholder({ mime, bytes, attachmentId });
        return next;
      }
    }

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walk(v, depth + 1);
    }
    return out;
  };

  const sanitized = walk(value, 0);
  return { value: sanitized, replacedCount };
}

export function enforcePayloadSizeLimit(
  value,
  {
    maxBytes = DEFAULT_SSE_EVENT_MAX_BYTES,
    label = "payload"
  } = {}
) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return {
      serialized: JSON.stringify({
        type: "payload.omitted",
        reason: "unserializable",
        label
      }),
      truncated: true,
      bytes: 0
    };
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes <= maxBytes) {
    return { serialized, truncated: false, bytes };
  }
  return {
    serialized: JSON.stringify({
      type: "payload.omitted",
      reason: "size_limit_exceeded",
      label,
      bytes,
      maxBytes
    }),
    truncated: true,
    bytes
  };
}
