// Asks the DevMoter Security Agent (`devmoter-security serve`, GET /v1/check)
// whether an operation is blocked by an active countermeasure.
//
// Opt-in: without DEVMOTER_SECURITY_AGENT_URL, FAST behaves as before. Once
// configured, an agent that cannot be reached or answers unexpectedly denies
// everything except reads (fail closed).

import { readFile } from "node:fs/promises";
import { createAgentSignIn } from "./security-agent-sign-in.mjs";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_RESPONSE_CHARS = 64 * 1024;

/** The principal FAST's Codex subagents present to the Security Agent. */
export const FAST_AGENT_PRINCIPAL = "agent:fast-codex";

export function createDefenseGate({ url, token, signInUser = "", timeoutMs = 1500, fetchImpl = fetch, homeSsoApi = "" }) {
  async function redeemChat(payload) {
    const { ticket, threadId } = payload;
      let target;
      try { target = new URL("/v1/auth/chat-delegation/redeem", url); }
      catch { return null; }
      if (target.protocol !== "http:" || !LOOPBACK.has(target.hostname) || !/^dsasvc_[0-9a-f]{64}$/.test(token || "")) return null;
      if (!/^dsachat_[0-9a-f]{64}$/.test(ticket) || !/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) return null;
      try {
        const res = await fetchImpl(target, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(timeoutMs),
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (res.status !== 200) { await res.body?.cancel(); return null; }
        const text = await res.text();
        if (text.length > 2048) return null;
        const result = JSON.parse(text);
        return result?.allowed === true && typeof result.owner === "string" && result.owner.length <= 64 ? result.owner : null;
      } catch { return null; }

  }
  return {
    /** Sign-in with the owner's Security Agent accounts (see `security-agent-sign-in.mjs`). */
    signIn: createAgentSignIn({ url, token, owner: signInUser, fetchImpl }),
    homeSsoRequest: homeSsoApi ? async (op, payload) => {
      let base;
      try { base = new URL(homeSsoApi); } catch { return null; }
      if (base.protocol !== "http:" || !LOOPBACK.has(base.hostname) || base.username || base.password || base.pathname !== "/" || base.search || base.hash ||
          !/^dsasvc_[0-9a-f]{64}$/.test(token || "") || !["redeem", "verify", "end"].includes(op)) return null;
      try {
        const res = await fetchImpl(new URL("/api/home/v1/workspaces/fast-sso/" + op, base), {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          body: JSON.stringify(payload)
        });
        if (res.status !== 200 || !res.body) { await res.body?.cancel(); return null; }
        const reader = res.body.getReader(), chunks = [];
        let size = 0;
        try {
          for (;;) {
            const item = await reader.read();
            if (item.done) break;
            size += item.value.byteLength;
            if (size > 4096) return null;
            chunks.push(item.value);
          }
          return JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } finally { await reader.cancel().catch(() => {}); }
      } catch { return null; }
    } : undefined,
    /** Redeem a HOME-issued read ticket using FAST's own credential, never HOME's session. */
    async redeemChatRead(ticket, threadId) {
      return redeemChat({ version: 1, backend: "codex", action: "read-thread", threadId, ticket });
    },
    async redeemChatAccept(ticket, threadId, turnId, approvalId) {
      if (typeof turnId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(turnId) || typeof approvalId !== "string" || !/^[0-9a-f]{64}$/.test(approvalId)) return null;
      return redeemChat({ version: 1, backend: "codex", action: "accept-approval", threadId, turnId, approvalId, ticket });
    },
    async redeemChatDecline(ticket, threadId, turnId, approvalId) {
      if (typeof turnId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(turnId) || typeof approvalId !== "string" || !/^[0-9a-f]{64}$/.test(approvalId)) return null;
      return redeemChat({ version: 1, backend: "codex", action: "decline-approval", threadId, turnId, approvalId, ticket });
    },
    async redeemChatInterrupt(ticket, threadId, turnId) {
      if (typeof turnId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(turnId)) return null;
      return redeemChat({ version: 1, backend: "codex", action: "interrupt-turn", threadId, turnId, ticket });
    },
    async redeemChatSend(ticket, threadId, requestId, textDigest) {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || !/^[0-9a-f]{64}$/.test(textDigest)) return null;
      return redeemChat({ version: 1, backend: "codex", action: "send-message", threadId, requestId, textDigest, ticket });
    },
    /**
     * Base URL and API key that send a provider's requests through the
     * Agent's Secret Broker (`/v1/broker/forward/<lease>`); the key is FAST's
     * service token, never the leased secret. `upstreamBaseUrl`'s path is kept.
     */
    forwardBase(leaseId, upstreamBaseUrl) {
      let base;
      let upstream;
      try {
        base = new URL(url);
        upstream = new URL(upstreamBaseUrl);
      } catch {
        return { ok: false, error: "invalid url" };
      }
      if (base.protocol !== "http:" || !LOOPBACK.has(base.hostname)) return { ok: false, error: "the agent url must be loopback http" };
      if (!token) return { ok: false, error: "no token" };
      if (typeof leaseId !== "string" || !/^lease_[A-Za-z0-9]{1,128}$/.test(leaseId)) return { ok: false, error: "invalid lease id" };
      return { ok: true, baseUrl: `${base.origin}/v1/broker/forward/${leaseId}${upstream.pathname.replace(/\/+$/, "")}`, apiKey: token };
    },
    /** Authenticated connectivity/permission probe for readiness reporting. */
    async ping() {
      let target;
      try {
        target = new URL("/v1/check", url);
      } catch {
        return { available: false, reason: "invalid url" };
      }
      if (target.protocol !== "http:" || !LOOPBACK.has(target.hostname)) return { available: false, reason: "the agent url must be loopback http" };
      if (!token) return { available: false, reason: "no token" };
      target.searchParams.set("principal", FAST_AGENT_PRINCIPAL);
      target.searchParams.set("op", "read");
      try {
        const response = await fetchImpl(target, {
          headers: { authorization: `Bearer ${token}` },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (response.status === 401) return { available: false, reason: "service token rejected" };
        if (response.status !== 200 && response.status !== 403) return { available: false, reason: `HTTP ${response.status}` };
        const text = await response.text();
        if (text.length > MAX_RESPONSE_CHARS) return { available: false, reason: "oversized response" };
        const body = JSON.parse(text);
        if (typeof body?.allowed !== "boolean" || body.allowed !== (response.status === 200)) return { available: false, reason: "malformed decision" };
        return { available: true };
      } catch (error) {
        return { available: false, reason: error?.name === "TimeoutError" ? "timeout" : "unreachable" };
      }
    },
    async check(principal, op) {
      const closed = why => ({ allowed: op === "read", reason: `the security agent is unavailable (${why})` });
      let target;
      try {
        target = new URL("/v1/check", url);
      } catch {
        return closed("invalid url");
      }
      if (target.protocol !== "http:" || !LOOPBACK.has(target.hostname)) return closed("the agent url must be loopback http");
      if (!token) return closed("no token");
      target.searchParams.set("principal", principal);
      target.searchParams.set("op", op);
      try {
        const response = await fetchImpl(target, {
          headers: { authorization: `Bearer ${token}` },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (response.status !== 200 && response.status !== 403) return closed(`HTTP ${response.status}`);
        const text = await response.text();
        if (text.length > MAX_RESPONSE_CHARS) return closed("oversized response");
        const body = JSON.parse(text);
        if (typeof body?.allowed !== "boolean" || body.allowed !== (response.status === 200)) return closed("malformed decision");
        return { allowed: body.allowed, reason: typeof body.reason === "string" ? body.reason : "" };
      } catch (error) {
        return closed(error?.name === "TimeoutError" ? "timeout" : "unreachable");
      }
    },
    /**
     * Validates a caller-presented service token for one read-only principal.
     * This deliberately uses the caller's token, not FAST's own service token:
     * possession of FAST's broader credential must never be confused with a
     * HOME credential. A 403 decision proves the token authenticated but is not
     * authorization to serve the request.
     */
    async validateServiceToken(serviceToken, principal, op = "read") {
      const closed = (why, status = 503) => ({ authenticated: false, authorized: false, unavailable: status === 503, reason: why });
      let target;
      try {
        target = new URL("/v1/check", url);
      } catch {
        return closed("invalid url");
      }
      if (target.protocol !== "http:" || !LOOPBACK.has(target.hostname)) return closed("the agent url must be loopback http");
      if (typeof serviceToken !== "string" || serviceToken.length < 8 || serviceToken.length > 512 || /\s/.test(serviceToken)) {
        return { authenticated: false, authorized: false, unavailable: false, reason: "invalid token" };
      }
      target.searchParams.set("principal", principal);
      target.searchParams.set("op", op);
      try {
        const response = await fetchImpl(target, {
          headers: { authorization: `Bearer ${serviceToken}` },
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (response.status !== 200 && response.status !== 403) return closed(`HTTP ${response.status}`, response.status === 401 ? 401 : 503);
        const text = await response.text();
        if (text.length > MAX_RESPONSE_CHARS) return closed("oversized response");
        const body = JSON.parse(text);
        if (typeof body?.allowed !== "boolean" || body.allowed !== (response.status === 200)) {
          return { authenticated: false, authorized: false, unavailable: false, reason: "token is not valid for this principal" };
        }
        return {
          authenticated: true,
          authorized: body.allowed,
          unavailable: false,
          reason: typeof body.reason === "string" ? body.reason : ""
        };
      } catch (error) {
        if (error instanceof SyntaxError) return { authenticated: false, authorized: false, unavailable: false, reason: "token is not valid for this principal" };
        return closed(error?.name === "TimeoutError" ? "timeout" : "unreachable");
      }
    }
  };
}

/** Reads DEVMOTER_SECURITY_AGENT_URL and DEVMOTER_SECURITY_AGENT_TOKEN(_FILE); null when the URL is unset. */
export async function defenseGateFromEnv(env = process.env) {
  const url = String(env.DEVMOTER_SECURITY_AGENT_URL || "").trim();
  if (!url) return null;
  let token = String(env.DEVMOTER_SECURITY_AGENT_TOKEN || "").trim();
  if (!token && env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE) {
    token = (await readFile(env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE, "utf8").catch(() => "")).trim();
  }
  return createDefenseGate({ url, token, signInUser: String(env.DEVMOTER_SECURITY_AGENT_SIGN_IN_USER || "").trim(), homeSsoApi: String(env.DEVMOTER_FAST_HOME_SSO_API || "").trim() });
}

/** Throws a 403 error when `gate` denies `op` for `principal`; a null gate allows everything. */
export async function assertDefenseAllows(gate, principal, op) {
  if (!gate) return;
  const decision = await gate.check(principal, op);
  if (decision.allowed) return;
  const error = new Error(`The DevMoter Security Agent blocked this operation: ${decision.reason}`);
  error.statusCode = 403;
  error.status = 403;
  error.code = "DEVMOTER_SECURITY_BLOCKED";
  throw error;
}
