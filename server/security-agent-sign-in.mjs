// Staged FAST sign-in with the owner's Security Agent accounts, next to FAST's own methods.
// The Agent session token stays in this process (never in the browser or on disk); the
// FAST session that carries it is accepted only while the Agent still accepts the token, so
// a restart, an Agent-side revoke or an unreachable Agent ends it (fail closed). Basic Auth,
// local recovery, passkeys and OAuth sessions are untouched. Only `owner`, the Agent account
// that is FAST's owner, may sign in: other Agent users never become FAST's owner.
import { randomBytes } from "node:crypto";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MAX_RESPONSE_CHARS = 64 * 1024;
const PASS_THROUGH = new Set([400, 401, 403, 423, 429]);

export function createAgentSignIn({ url, token, owner = "", timeoutMs = 3000, recheckMs = 30_000, fetchImpl = fetch, now = Date.now }) {
  const bound = new Map();

  async function call(method, path, { session, device, body } = {}) {
    let base;
    try {
      base = new URL(url);
    } catch {
      return { status: 0, data: {} };
    }
    if (base.protocol !== "http:" || !LOOPBACK.has(base.hostname) || !token) return { status: 0, data: {} };
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    if (session) headers["x-devmoter-session"] = session;
    if (device) headers["x-devmoter-device"] = device;
    try {
      const res = await fetchImpl(new URL(path, base.origin), { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      const text = await res.text();
      if (text.length > MAX_RESPONSE_CHARS) return { status: 0, data: {} };
      const data = JSON.parse(text || "{}");
      return { status: res.status, data: data && typeof data === "object" ? data : {} };
    } catch {
      return { status: 0, data: {} };
    }
  }

  return {
    enabled: Boolean(owner),
    async login({ user, password, code }) {
      // Refused here, so guesses at other names never reach the Agent or its lockouts.
      if (!owner || String(user ?? "") !== owner) return { ok: false, status: 401, error: "invalid-credentials" };
      // The Agent puts this name in FAST's own namespace (`service issue --sign-in`).
      const device = `fast-${randomBytes(12).toString("hex")}`;
      const body = { user: String(user ?? ""), password: String(password ?? ""), device };
      if (typeof code === "string" && /^\d{6}$/.test(code)) body.code = code;
      const r = await call("POST", "/v1/auth/login", { body: JSON.stringify(body) });
      if (r.status === 200 && typeof r.data.token === "string" && r.data.token) {
        return { ok: true, token: r.data.token, device, user: owner, mfa: r.data.session?.mfa === true };
      }
      if (PASS_THROUGH.has(r.status)) return { ok: false, status: r.status, error: String(r.data.error || "sign-in-failed").slice(0, 64) };
      return { ok: false, status: 503, error: "security-agent-unavailable" };
    },
    bind(sessionId, { token: agentToken, device }) {
      bound.set(sessionId, { token: agentToken, device, checkedAt: now() });
    },
    async verify(sessionId) {
      const b = bound.get(sessionId);
      if (!b) return false;
      if (now() - b.checkedAt < recheckMs) return true;
      const r = await call("GET", "/v1/auth/session", { session: b.token, device: b.device });
      if (r.status === 200) {
        b.checkedAt = now();
        return true;
      }
      // Unreachable: refuse for now but keep the binding so the session works again once the Agent is back.
      if (r.status !== 0 && r.status < 500) bound.delete(sessionId);
      return false;
    },
    async logout(sessionId) {
      const b = bound.get(sessionId);
      bound.delete(sessionId);
      if (b) await call("POST", "/v1/auth/logout", { session: b.token, device: b.device, body: "{}" });
    },
    async logoutExcept(keepId) {
      await Promise.all([...bound.keys()].filter(id => id !== keepId).map(id => this.logout(id)));
    }
  };
}
