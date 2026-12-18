import { extname } from "node:path";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const ALLOWED_IMAGE_FORMATS = new Map([
  ["image/jpeg", ".jpg"],
  ["image/png", ".png"],
  ["image/webp", ".webp"],
  ["image/gif", ".gif"]
]);

const ALLOWED_DOCUMENT_FORMATS = new Map([
  ["application/pdf", ".pdf"]
]);

const ALLOWED_TEXT_MIMES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "text/yaml",
  "application/yaml",
  "application/x-yaml",
  "text/xml",
  "application/xml",
  "text/css",
  "text/javascript",
  "application/javascript",
  "application/x-javascript",
  "text/typescript",
  "application/typescript",
  "text/x-typescript",
  "text/x-python",
  "text/x-python-script",
  "application/x-python-code",
  "text/x-shellscript",
  "application/x-sh",
  "text/x-sh",
  "text/x-c",
  "text/x-c++",
  "text/x-csrc",
  "text/x-c++src",
  "text/x-chdr",
  "text/x-java-source",
  "text/x-go",
  "text/x-rust",
  "text/x-ruby",
  "text/x-php",
  "text/x-diff",
  "text/x-patch",
  "application/toml",
  "text/x-toml",
  "application/sql",
  "text/x-sql"
]);

const BINARY_EXTENSION_TO_MIME = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".pdf", "application/pdf"]
]);

const TEXT_EXTENSION_TO_MIME = new Map([
  [".txt", "text/plain"],
  [".log", "text/plain"],
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".csv", "text/csv"],
  [".tsv", "text/tab-separated-values"],
  [".json", "application/json"],
  [".yaml", "application/yaml"],
  [".yml", "application/yaml"],
  [".xml", "application/xml"],
  [".css", "text/css"],
  [".js", "text/javascript"],
  [".mjs", "text/javascript"],
  [".cjs", "text/javascript"],
  [".ts", "text/typescript"],
  [".tsx", "text/typescript"],
  [".py", "text/x-python"],
  [".sh", "text/x-shellscript"]
]);

const BLOCKED_EXTENSIONS = new Set([
  ".html", ".htm", ".xhtml", ".shtml", ".mht", ".mhtml",
  ".svg", ".svgz",
  ".exe", ".dll", ".so", ".dylib", ".bin", ".com", ".msi", ".scr", ".wasm",
  ".bat", ".cmd", ".ps1", ".vbs", ".wsf", ".hta",
  ".zip", ".jar", ".war", ".ear", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".7z", ".rar",
  ".apk", ".ipa", ".dmg", ".iso", ".img",
  ".bmp", ".ico", ".tif", ".tiff"
]);

function unsupportedFormatError(message, code = "UNSUPPORTED_ATTACHMENT_FORMAT") {
  return Object.assign(new Error(message), { status: 415, statusCode: 415, code });
}

function invalidAttachmentError(message, code = "INVALID_ATTACHMENT") {
  return Object.assign(new Error(message), { status: 400, statusCode: 400, code });
}

export function normalizeMime(value) {
  return String(value || "").split(";", 1)[0].trim().toLowerCase();
}

function normalizedExtension(fileName) {
  const raw = String(fileName || "").trim();
  if (!raw) return "";
  return extname(raw).toLowerCase();
}

function hasPrefix(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (buffer[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function hasAscii(buffer, text, offset = 0) {
  if (buffer.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (buffer[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function containsBinaryControlBytes(buffer) {
  for (let i = 0; i < buffer.length; i += 1) {
    const byte = buffer[i];
    if (
      byte === 0x00 ||
      (byte >= 0x01 && byte <= 0x08) ||
      byte === 0x0b ||
      (byte >= 0x0e && byte <= 0x1f) ||
      byte === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

export function sniffBinaryFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return null;

  // Allowed binary formats
  if (hasPrefix(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mime: "image/png", extension: ".png", category: "image", allowed: true };
  }
  if (hasPrefix(buffer, [0xff, 0xd8, 0xff])) {
    return { mime: "image/jpeg", extension: ".jpg", category: "image", allowed: true };
  }
  if (hasAscii(buffer, "GIF87a") || hasAscii(buffer, "GIF89a")) {
    return { mime: "image/gif", extension: ".gif", category: "image", allowed: true };
  }
  if (buffer.length >= 12 && hasAscii(buffer, "RIFF", 0) && hasAscii(buffer, "WEBP", 8)) {
    return { mime: "image/webp", extension: ".webp", category: "image", allowed: true };
  }
  if (hasAscii(buffer, "%PDF-")) {
    return { mime: "application/pdf", extension: ".pdf", category: "document", allowed: true };
  }

  // Disallowed known binary formats
  if (hasPrefix(buffer, [0x7f, 0x45, 0x4c, 0x46])) {
    return { mime: "application/x-elf", extension: ".elf", category: "binary", allowed: false };
  }
  if (
    hasPrefix(buffer, [0xfe, 0xed, 0xfa, 0xce]) ||
    hasPrefix(buffer, [0xfe, 0xed, 0xfa, 0xcf]) ||
    hasPrefix(buffer, [0xce, 0xfa, 0xed, 0xfe]) ||
    hasPrefix(buffer, [0xcf, 0xfa, 0xed, 0xfe]) ||
    hasPrefix(buffer, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return { mime: "application/x-mach-binary", extension: ".bin", category: "binary", allowed: false };
  }
  if (hasPrefix(buffer, [0x00, 0x61, 0x73, 0x6d])) {
    return { mime: "application/wasm", extension: ".wasm", category: "binary", allowed: false };
  }
  if (
    hasPrefix(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
    hasPrefix(buffer, [0x50, 0x4b, 0x05, 0x06]) ||
    hasPrefix(buffer, [0x50, 0x4b, 0x07, 0x08])
  ) {
    return { mime: "application/zip", extension: ".zip", category: "archive", allowed: false };
  }
  if (hasPrefix(buffer, [0x1f, 0x8b])) {
    return { mime: "application/gzip", extension: ".gz", category: "archive", allowed: false };
  }
  if (hasPrefix(buffer, [0x42, 0x5a, 0x68])) {
    return { mime: "application/x-bzip2", extension: ".bz2", category: "archive", allowed: false };
  }
  if (hasPrefix(buffer, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return { mime: "application/x-7z-compressed", extension: ".7z", category: "archive", allowed: false };
  }
  if (hasPrefix(buffer, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
    return { mime: "application/vnd.rar", extension: ".rar", category: "archive", allowed: false };
  }
  if (hasPrefix(buffer, [0x00, 0x00, 0x01, 0x00])) {
    return { mime: "image/x-icon", extension: ".ico", category: "image", allowed: false };
  }
  if (hasPrefix(buffer, [0x49, 0x49, 0x2a, 0x00]) || hasPrefix(buffer, [0x4d, 0x4d, 0x00, 0x2a])) {
    return { mime: "image/tiff", extension: ".tiff", category: "image", allowed: false };
  }
  if (buffer.length >= 14 && hasPrefix(buffer, [0x42, 0x4d]) && buffer.readUInt32LE(2) === buffer.length) {
    return { mime: "image/bmp", extension: ".bmp", category: "image", allowed: false };
  }
  if (hasPrefix(buffer, [0x4d, 0x5a]) && containsBinaryControlBytes(buffer.subarray(0, Math.min(buffer.length, 512)))) {
    return { mime: "application/x-msdownload", extension: ".exe", category: "binary", allowed: false };
  }

  return null;
}

function decodeValidUtf8Text(buffer) {
  if (containsBinaryControlBytes(buffer)) return null;
  try {
    return UTF8_DECODER.decode(buffer);
  } catch {
    return null;
  }
}

function detectActiveMarkup(text) {
  const head = text.replace(/^\uFEFF/, "").trimStart().slice(0, 1024).toLowerCase();
  if (/^<svg(?:\s|>|\/)/.test(head) || (/^<\?xml[\s\S]*?<svg(?:\s|>|\/)/.test(head))) {
    return "image/svg+xml";
  }
  if (/^(?:<!doctype\s+html\b|<html(?:\s|>)|<head(?:\s|>)|<body(?:\s|>)|<script(?:\s|>)|<iframe(?:\s|>)|<object(?:\s|>)|<embed(?:\s|>))/.test(head)) {
    return "text/html";
  }
  return null;
}

function isGenericMime(mime) {
  return !mime || mime === "application/octet-stream";
}

function assertConsistentDeclaredMimes(declaredMime, dataUrlMime) {
  if (!isGenericMime(declaredMime) && !isGenericMime(dataUrlMime) && declaredMime !== dataUrlMime) {
    throw unsupportedFormatError(
      `Declared MIME type (${declaredMime}) does not match data URL MIME type (${dataUrlMime})`
    );
  }
}

function assertSafeExtensionForMime(fileName, actualMime, category) {
  const ext = normalizedExtension(fileName);
  if (!ext) return;
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw unsupportedFormatError(`Attachment file extension (${ext}) is not allowed`);
  }
  const expectedBinaryMime = BINARY_EXTENSION_TO_MIME.get(ext);
  if (expectedBinaryMime && expectedBinaryMime !== actualMime) {
    throw unsupportedFormatError(
      `Attachment file extension (${ext}) does not match actual file format (${actualMime})`
    );
  }
  if (category !== "text" && TEXT_EXTENSION_TO_MIME.has(ext)) {
    throw unsupportedFormatError(
      `Attachment file extension (${ext}) does not match actual file format (${actualMime})`
    );
  }
}

export function verifyImageAttachment({ buffer, declaredMime, dataUrlMime = "", fileName = "" }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw invalidAttachmentError("Image is empty");
  }

  const normalizedDeclared = normalizeMime(declaredMime);
  const normalizedDataUrl = normalizeMime(dataUrlMime);
  assertConsistentDeclaredMimes(normalizedDeclared, normalizedDataUrl);

  const expectedMime = !isGenericMime(normalizedDeclared) ? normalizedDeclared : normalizedDataUrl;
  const extension = ALLOWED_IMAGE_FORMATS.get(expectedMime);
  if (!extension) {
    throw unsupportedFormatError("Only JPEG, PNG, WebP, and GIF images are supported");
  }

  const sniffed = sniffBinaryFormat(buffer);
  if (!sniffed || !sniffed.allowed || sniffed.category !== "image") {
    throw unsupportedFormatError(
      `Image content does not match declared MIME type (${expectedMime})`
    );
  }
  if (sniffed.mime !== expectedMime) {
    throw unsupportedFormatError(
      `Image content (${sniffed.mime}) does not match declared MIME type (${expectedMime})`
    );
  }

  assertSafeExtensionForMime(fileName, sniffed.mime, "image");

  return {
    mime: sniffed.mime,
    extension,
    category: "image",
    size: buffer.length
  };
}

export function verifyUploadAttachment({ buffer, declaredMime = "", dataUrlMime = "", fileName = "" }) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw invalidAttachmentError("Attachment is empty");
  }

  const normalizedDeclared = normalizeMime(declaredMime);
  const normalizedDataUrl = normalizeMime(dataUrlMime);
  assertConsistentDeclaredMimes(normalizedDeclared, normalizedDataUrl);

  const effectiveDeclared = !isGenericMime(normalizedDeclared)
    ? normalizedDeclared
    : (!isGenericMime(normalizedDataUrl) ? normalizedDataUrl : "");

  const ext = normalizedExtension(fileName);
  // Browsers (notably Chromium/Linux) often report TypeScript .ts files as video/mp2t.
  const isBrowserTypeScriptAlias = ext === ".ts" && effectiveDeclared === "video/mp2t";

  if (effectiveDeclared && !isBrowserTypeScriptAlias) {
    const allowedDeclared =
      ALLOWED_IMAGE_FORMATS.has(effectiveDeclared) ||
      ALLOWED_DOCUMENT_FORMATS.has(effectiveDeclared) ||
      ALLOWED_TEXT_MIMES.has(effectiveDeclared);
    if (!allowedDeclared) {
      throw unsupportedFormatError(`Unsupported attachment MIME type: ${effectiveDeclared}`);
    }
  }

  const sniffed = sniffBinaryFormat(buffer);
  if (sniffed) {
    if (!sniffed.allowed) {
      throw unsupportedFormatError(`Attachment format (${sniffed.mime}) is not allowed`);
    }
    if (effectiveDeclared && effectiveDeclared !== sniffed.mime) {
      throw unsupportedFormatError(
        `Attachment content (${sniffed.mime}) does not match declared MIME type (${effectiveDeclared})`
      );
    }
    assertSafeExtensionForMime(fileName, sniffed.mime, sniffed.category);
    return {
      mime: sniffed.mime,
      extension: sniffed.extension,
      category: sniffed.category,
      size: buffer.length
    };
  }

  // Binary format was declared, but actual content did not match any binary signature.
  if (
    effectiveDeclared &&
    (ALLOWED_IMAGE_FORMATS.has(effectiveDeclared) || ALLOWED_DOCUMENT_FORMATS.has(effectiveDeclared))
  ) {
    throw unsupportedFormatError(
      `Attachment content does not match declared MIME type (${effectiveDeclared})`
    );
  }

  const text = decodeValidUtf8Text(buffer);
  if (text === null) {
    throw unsupportedFormatError("Unsupported or unrecognized binary attachment format");
  }

  const activeMarkup = detectActiveMarkup(text);
  if (activeMarkup) {
    throw unsupportedFormatError(`Active markup attachment (${activeMarkup}) is not allowed`);
  }

  const resolvedMime = isBrowserTypeScriptAlias
    ? "text/typescript"
    : (effectiveDeclared || TEXT_EXTENSION_TO_MIME.get(ext) || "text/plain");
  if (resolvedMime === "application/json") {
    try {
      JSON.parse(text);
    } catch {
      throw unsupportedFormatError("Attachment content is not valid JSON");
    }
  }

  assertSafeExtensionForMime(fileName, resolvedMime, "text");

  return {
    mime: resolvedMime,
    extension: ext || ".txt",
    category: "text",
    size: buffer.length
  };
}
