import { redactLogText } from "./secret-redaction.mjs";

/**
 * The message to show a client for a caught value. Only an Error's own
 * `message` is used; anything else that was thrown (a string, an object, a
 * stack dump) is replaced by `fallback`, so stack traces never reach a response.
 */
export function errorMessage(error, fallback = "Unexpected error") {
  if (error instanceof Error && typeof error.message === "string" && error.message) return error.message;
  return fallback;
}

const MAX_RPC_ERROR_LENGTH = 400;

/**
 * Sanitize an RPC error message before returning it to a client:
 * - drops stack trace lines
 * - redacts known secrets and common token/header patterns
 * - masks local home directory and absolute filesystem paths
 * - bounds the returned message length
 */
export function rpcErrorMessage(error, options = {}) {
  const { fallback = "RPC request failed", secrets = [], homeDir = "" } = options;
  const raw = errorMessage(error, fallback);
  if (raw === fallback) return fallback;

  let text = raw.split(/\r?\n\s+at\s+/)[0].trim();
  text = redactLogText(text, secrets);
  if (homeDir) {
    text = text.split(homeDir).join("<home>");
  }
  text = text.replace(
    /(?:\/(?:home|Users|root|tmp|var|etc|opt|private)\/[^\s"'`,;)\]]+|[A-Za-z]:\\(?:Users|Windows|Program Files)[^\s"'`,;)\]]*)/g,
    "<path>"
  );
  if (!text) return fallback;
  return text.length > MAX_RPC_ERROR_LENGTH ? `${text.slice(0, MAX_RPC_ERROR_LENGTH)}…` : text;
}
