import { randomBytes } from "node:crypto";

export const HOME_CHAT_DECLINE_PATH = "/v1/home/chat/decline";
export const HOME_CHAT_ACCEPT_PATH = "/v1/home/chat/accept";
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TICKET = /^dsachat_[0-9a-f]{64}$/;
const METHODS = new Map([
  ["item/commandExecution/requestApproval", "command"],
  ["item/fileChange/requestApproval", "file-change"]
]);
const identities = new WeakMap();
const inspected = new WeakSet();

function instanceId(request) {
  const fingerprint = JSON.stringify([request.id, request.method, request.params]);
  let instance = identities.get(request);
  if (!instance || instance.fingerprint !== fingerprint) {
    instance = { id: randomBytes(32).toString("hex"), fingerprint };
    identities.set(request, instance);
  }
  return instance.id;
}
function matches(request, threadId, turnId) {
  return request && typeof request === "object" &&
    request.params?.threadId === threadId && request.params?.turnId === turnId &&
    METHODS.has(request.method);
}
/** Advisory only. Evaluate the original server-owned request, not the shortened
 * preview or browser-provided claims. Never interpret an advisory scan as permission. */
export function inspectApprovalSafety(request, safety) {
  if (!safety || !request || !METHODS.has(request.method)) return "unavailable";
  try {
    const params = request.params;
    if (!params || typeof params.threadId !== "string" || !ID.test(params.threadId)) return "unavailable";
    const kind = METHODS.get(request.method);
    const command = params.command;
    if (kind === "command" && (typeof command !== "string" || !command.trim() || Buffer.byteLength(command, "utf8") > 16384)) return "unavailable";
    const homeRun = "codex-home:" + params.threadId;
    if (!inspected.has(request)) {
      const action = kind === "command" ? command : String(params.grantRoot || "");
      safety.loopDetector.record(homeRun, {
        action, tool: request.method,
        details: { cwd: params.cwd ?? null, grantRoot: params.grantRoot ?? null }
      });
      inspected.add(request);
    }
    const nativeLoop = safety.loopDetector.inspect("codex:" + params.threadId);
    const homeLoop = safety.loopDetector.inspect(homeRun);
    if (typeof nativeLoop?.paused !== "boolean" || typeof homeLoop?.paused !== "boolean") return "unavailable";
    if (nativeLoop.paused || homeLoop.paused) return "loop-paused";
    if (kind === "file-change") return "review-required";
    const scan = safety.scanCommand(command);
    if (typeof scan?.dangerous !== "boolean") return "unavailable";
    return scan.dangerous ? "high-risk" : "review-required";
  } catch { return "unavailable"; }
}
/** The HOME accept path is intentionally limited to fully displayable ordinary
 * command requests. Complex permission amendments, file changes, redacted or
 * truncated reviews must still use the existing FAST interface. */
export function fullCommandReview(request, redact) {
  if (request?.method !== "item/commandExecution/requestApproval") return null;
  const p = request.params;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const allowed = new Set(["threadId", "turnId", "itemId", "command", "cwd", "reason", "availableDecisions"]);
  if (Object.keys(p).some(key => !allowed.has(key) && p[key] !== null && p[key] !== undefined)) return null;
  if (!ID.test(p.threadId ?? "") || !ID.test(p.turnId ?? "") || !ID.test(p.itemId ?? "")) return null;
  if (p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes("accept"))) return null;
  if (typeof p.command !== "string" || !p.command.trim() || typeof p.cwd !== "string" || !p.cwd.startsWith("/")) return null;
  if (p.reason != null && typeof p.reason !== "string") return null;
  const review = { command: p.command, cwd: p.cwd, reason: p.reason ?? "", itemId: p.itemId };
  for (const value of Object.values(review)) {
    if (value.length > 2048 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(value) || redact(value) !== value) return null;
  }
  return review;
}
export function projectPendingApprovals(requests, threadId, turnId, redact, safety, allowAccept = false) {
  if (!(requests instanceof Map) || !ID.test(threadId) || typeof turnId !== "string" || !ID.test(turnId)) return [];
  const result = [];
  for (const request of requests.values()) {
    if (!matches(request, threadId, turnId)) continue;
    const kind = METHODS.get(request.method);
    const command = typeof request.params.command === "string" ? request.params.command : "";
    const reason = typeof request.params.reason === "string" ? request.params.reason : "";
    const description = redact(kind === "command" ? command || reason : reason);
    const state = inspectApprovalSafety(request, safety);
    const review = allowAccept && state === "review-required" ? fullCommandReview(request, redact) : null;
    result.push({ approvalId: instanceId(request), turnId, kind, description: String(description || "").slice(0, 2048), safety: state, ...(review ? { review } : {}) });
    if (result.length >= 10) break;
  }
  return result;
}
function parseDecision(value, action) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 7 ||
      value.version !== 1 || value.backend !== "codex" || value.action !== action ||
      typeof value.threadId !== "string" || !ID.test(value.threadId) ||
      typeof value.turnId !== "string" || !ID.test(value.turnId) ||
      typeof value.approvalId !== "string" || !DIGEST.test(value.approvalId) ||
      typeof value.ticket !== "string" || !TICKET.test(value.ticket)) return null;
  return { threadId: value.threadId, turnId: value.turnId, approvalId: value.approvalId, ticket: value.ticket };
}
export const parseDecline = value => parseDecision(value, "decline-approval");
export const parseAccept = value => parseDecision(value, "accept-approval");

/** Resolve the original pending object immediately before the synchronous response.
 * A reused RPC id or restarted backend cannot match an old approval instance.
 * Deliberately no accept / acceptForSession path.
 */
export async function declineDelegatedApproval(payload, { authorize, requests, decline }) {
  const input = parseDecline(payload);
  const fail = (status, error, outcome = "not-dispatched") => ({ status, body: { error, outcome } });
  if (!input) return fail(400, "invalid-request");
  let dispatched = false;
  try {
    if (!await authorize(input)) return fail(403, "delegation-denied");
    for (const [key, request] of requests.entries()) {
      if (!matches(request, input.threadId, input.turnId) || instanceId(request) !== input.approvalId) continue;
      if (requests.get(key) !== request || String(request.id) !== String(key)) return fail(409, "approval-stale");
      dispatched = true;
      decline(request.id, "decline");
      return { status: 200, body: { version: 1, backend: "codex", accepted: true, threadId: input.threadId, turnId: input.turnId, approvalId: input.approvalId } };
    }
    return fail(409, "approval-stale");
  } catch { return fail(503, "approval-unavailable", dispatched ? "unknown" : "not-dispatched"); }
}

/** A human can approve one ordinary, completely reviewed command. Re-evaluate
 * the original request after asynchronous policy checks and before responding. */
export async function acceptDelegatedApproval(payload, { authorize, requests, checkExecution, safety, redact, accept }) {
  const input = parseAccept(payload);
  const fail = (status, error, outcome = "not-dispatched") => ({ status, body: { error, outcome } });
  if (!input) return fail(400, "invalid-request");
  let dispatched = false;
  try {
    if (!await authorize(input)) return fail(403, "delegation-denied");
    for (const [key, request] of requests.entries()) {
      if (!matches(request, input.threadId, input.turnId) || instanceId(request) !== input.approvalId) continue;
      if (!fullCommandReview(request, redact) || inspectApprovalSafety(request, safety) !== "review-required") return fail(403, "manual-fast-review-required");
      await checkExecution();
      if (requests.get(key) !== request || String(request.id) !== String(key) ||
          !matches(request, input.threadId, input.turnId) || instanceId(request) !== input.approvalId ||
          !fullCommandReview(request, redact) || inspectApprovalSafety(request, safety) !== "review-required") return fail(409, "approval-stale-or-blocked");
      dispatched = true;
      accept(request.id, "accept");
      return { status: 200, body: { version: 1, backend: "codex", accepted: true, threadId: input.threadId, turnId: input.turnId, approvalId: input.approvalId } };
    }
    return fail(409, "approval-stale");
  } catch { return fail(503, "approval-unavailable", dispatched ? "unknown" : "not-dispatched"); }
}
