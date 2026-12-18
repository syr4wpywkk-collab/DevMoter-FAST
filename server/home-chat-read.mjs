const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TICKET = /^dsachat_[0-9a-f]{64}$/;
export const HOME_CHAT_READ_PATH = "/v1/home/chat/read";

export function parseReadRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.keys(value).length !== 5 || value.version !== 1 || value.backend !== "codex" || value.action !== "read-thread" ||
      typeof value.threadId !== "string" || !ID.test(value.threadId) || typeof value.ticket !== "string" || !TICKET.test(value.ticket)) return null;
  return { threadId: value.threadId, ticket: value.ticket };
}

// Plain conversation text only. Never return tool output, raw RPC metadata or paths.
export function projectExecution(thread) {
  const latest = Array.isArray(thread?.turns) ? thread.turns.at(-1) : null;
  const turnId = typeof latest?.id === "string" && ID.test(latest.id) ? latest.id : null;
  const type = String(thread?.status?.type ?? "").toLowerCase().replace(/[-_]/g, "");
  const flags = Array.isArray(thread?.status?.activeFlags) ? thread.status.activeFlags : Array.isArray(thread?.status?.active_flags) ? thread.status.active_flags : [];
  const normalized = flags.slice(0, 32).map(v => String(v).toLowerCase().replace(/[-_]/g, ""));
  const turnStatus = String(latest?.status ?? "").toLowerCase().replace(/[-_]/g, "");
  let state = "unknown";
  if (type === "active" && normalized.includes("waitingonapproval")) state = "waiting_for_approval";
  else if (type === "active" && normalized.includes("waitingonuserinput")) state = "waiting_for_input";
  else if (type === "active" || turnStatus === "inprogress") state = "running";
  else if (type === "systemerror" || turnStatus === "failed") state = "failed";
  else if (turnStatus === "interrupted") state = "interrupted";
  else if (turnStatus === "completed") state = "completed";
  else if (type === "idle" && !latest) state = "idle";
  return { state, turnId };
}

export function projectTranscript(result, threadId) {
  const thread = result?.thread;
  if (thread?.id !== threadId || !Array.isArray(thread.turns)) return null;
  const messages = [];
  let remaining = 64 * 1024;
  let truncated = thread.turns.length > 40;
  for (const turn of thread.turns.slice(-40).reverse()) {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    if (items.length > 100) truncated = true;
    for (const item of items.slice(-100).reverse()) {
      let role, text;
      if (item?.type === "agentMessage" && typeof item.text === "string") {
        role = "assistant"; text = item.text;
      } else if (item?.type === "userMessage" && Array.isArray(item.content)) {
        role = "user";
        text = item.content.slice(0, 32).filter(x => x?.type === "text" && typeof x.text === "string").map(x => x.text.slice(0, 8192)).join("\n");
      } else continue;
      if (!text) continue;
      if (messages.length >= 100 || remaining <= 0) { truncated = true; continue; }
      const limited = text.slice(0, Math.min(8192, remaining));
      if (limited.length < text.length) truncated = true;
      remaining -= limited.length;
      messages.push({ role, text: limited });
    }
  }
  return { version: 1, backend: "codex", threadId, messages: messages.reverse(), truncated, execution: projectExecution(thread) };
}

/** No generic RPC; the injected reader is invoked only after authorization. */
export async function readDelegatedThread(payload, { authorize, readThread }) {
  const request = parseReadRequest(payload);
  if (!request) return { status: 400, body: { error: "invalid-request" } };
  try {
    if (!await authorize(request)) return { status: 403, body: { error: "delegation-denied" } };
    const body = projectTranscript(await readThread(request.threadId), request.threadId);
    return body ? { status: 200, body } : { status: 502, body: { error: "invalid-thread" } };
  } catch {
    return { status: 503, body: { error: "history-unavailable" } };
  }
}
