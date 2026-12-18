import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, opendir, statfs } from "node:fs/promises";
import { join } from "node:path";

export const HOME_CHAT_SEND_PATH = "/v1/home/chat/send";
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TICKET = /^dsachat_[0-9a-f]{64}$/;
const MAX_BYTES = 16 * 1024;
const MAX_CLAIMS = 100000;
const hash = value => createHash("sha256").update(value, "utf8").digest("hex");

export function parseSendRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 7 || value.version !== 1 || value.backend !== "codex" || value.action !== "send-message" ||
      typeof value.threadId !== "string" || !ID.test(value.threadId) ||
      typeof value.requestId !== "string" || !ID.test(value.requestId) ||
      typeof value.ticket !== "string" || !TICKET.test(value.ticket) ||
      typeof value.text !== "string" || !value.text.trim() || value.text.includes("\0") ||
      Buffer.byteLength(value.text, "utf8") > MAX_BYTES) return null;
  return { threadId: value.threadId, requestId: value.requestId, text: value.text, ticket: value.ticket };
}

/** Private host-owned ledger; no prompt, token or identity is stored in clear text.
 * Claims are retained even if a response is lost or Codex rejects an operation.
 * No automatic expiry/retry: an operator must reconcile uncertain outcomes.
 */
export async function claimSend(directory, owner, threadId, requestId) {
  // The supported FAST host is Linux. Node does not expose a portable openat(2)
  // for child paths. Fail closed rather than fall back to a checked pathname.
  if (process.platform !== "linux" || typeof process.getuid !== "function" ||
      !constants.O_NOFOLLOW || !constants.O_DIRECTORY ||
      (await statfs("/proc/self/fd")).type !== 0x9fa0) {
    throw new Error("private claim ledger unavailable");
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    // All further use, including both durability points, is relative to or
    // through this exact open directory. The configured path is not reused.
    const info = await parent.stat();
    if (!info.isDirectory() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) {
      throw new Error("unsafe claim directory");
    }
    const anchor = "/proc/self/fd/" + parent.fd;
    const key = hash(JSON.stringify([owner, threadId, requestId]));
    let count = 0;
    const dir = await opendir(anchor);
    for await (const entry of dir) {
      if (entry.name === key) return false;
      if (++count >= MAX_CLAIMS) throw new Error("claim ledger full");
    }
    let handle;
    try {
      handle = await open(join(anchor, key),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw error;
    }
    try { await handle.sync(); }
    finally { await handle.close(); }
    await parent.sync();
    return true;
  } finally { await parent.close(); }
}

/** No arbitrary model, cwd, sandbox, approval or tools in client input. */
export async function prepareDelegatedSend(payload, { authorize, checkExecution, claim }) {
  const input = parseSendRequest(payload);
  if (!input) return { status: 400, body: { error: "invalid-request" } };
  try {
    const owner = await authorize(input, hash(input.text));
    if (typeof owner !== "string" || !owner) return { status: 403, body: { error: "delegation-denied" } };
    await checkExecution();
    if (!await claim(owner, input.threadId, input.requestId)) {
      return { status: 409, body: { error: "duplicate-send", outcome: "unknown" } };
    }
    return { payload: { method: "turn/start", params: {
      threadId: input.threadId, clientUserMessageId: input.requestId,
      input: [{ type: "text", text: input.text }]
    } } };
  } catch { return { status: 503, body: { error: "send-unavailable", outcome: "not-dispatched" } }; }
}
