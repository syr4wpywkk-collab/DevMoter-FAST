import { projectExecution } from "./home-chat-read.mjs";

export const HOME_CHAT_INTERRUPT_PATH = "/v1/home/chat/interrupt";
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const TICKET = /^dsachat_[0-9a-f]{64}$/;
export function parseInterrupt(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 6 ||
      value.version !== 1 || value.backend !== "codex" || value.action !== "interrupt-turn" ||
      typeof value.threadId !== "string" || !ID.test(value.threadId) ||
      typeof value.turnId !== "string" || !ID.test(value.turnId) ||
      typeof value.ticket !== "string" || !TICKET.test(value.ticket)) return null;
  return { threadId: value.threadId, turnId: value.turnId, ticket: value.ticket };
}

/** A stale turn is rejected; never substitute the current turn for the requested one. */
export async function interruptDelegatedTurn(payload, { authorize, readThread, interrupt }) {
  const input = parseInterrupt(payload);
  const fail = (status, error, outcome = "not-dispatched") => ({ status, body: { error, outcome } });
  if (!input) return fail(400, "invalid-request");
  let dispatched = false;
  try {
    if (!await authorize(input)) return fail(403, "delegation-denied");
    const result = await readThread(input.threadId);
    if (result?.thread?.id !== input.threadId) return fail(503, "thread-unavailable");
    const execution = projectExecution(result.thread);
    if (execution.turnId !== input.turnId ||
        !["running", "waiting_for_approval", "waiting_for_input"].includes(execution.state)) return fail(409, "turn-not-active");
    dispatched = true;
    await interrupt(input.threadId, input.turnId);
    return { status: 200, body: { version: 1, backend: "codex", threadId: input.threadId, turnId: input.turnId, accepted: true } };
  } catch {
    return fail(503, "interrupt-unavailable", dispatched ? "unknown" : "not-dispatched");
  }
}
