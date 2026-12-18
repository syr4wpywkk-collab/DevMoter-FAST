/**
 * F16 Direct Security Agent Bridge for DevMoter-FAST.
 *
 * Contract-wraps FAST's 7 security/auth modules under DevMoter Security Agent
 * without breaking existing FAST login during staged migration:
 *   1. auth
 *   2. auth-guard
 *   3. passkey-auth
 *   4. secret-store
 *   5. secret-redaction
 *   6. verification-sandbox
 *   7. auth-audit
 *
 * Security invariants:
 * - Loopback HTTP only (rejects remote URLs, credentials in URL, redirects).
 * - Never caches positive authorization decisions.
 * - Fails closed when configured and Security Agent is unreachable/malformed.
 * - Opt-in via DEVMOTER_SECURITY_AGENT_URL so standalone FAST continues to work.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { redactLogText } from "./secret-redaction.mjs";

export const FAST_SECURITY_PRINCIPAL = "service:fast";
export const F16_WRAPPED_MODULES = Object.freeze([
  "auth",
  "auth-guard",
  "passkey-auth",
  "secret-store",
  "secret-redaction",
  "verification-sandbox",
  "auth-audit",
]);

const DEFENDED_OPS = new Set(["read", "mutation", "tool_execution", "secret_access", "network", "update"]);
const VALID_VERDICTS = new Set(["allow", "deny", "step_up"]);
const MAX_JSON_BYTES = 256 * 1024;

function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "localhost") return true;
  const v = isIP(bare);
  if (v === 4) return bare.split(".").map(Number)[0] === 127;
  return v === 6 && (bare === "::1" || bare === "0:0:0:0:0:0:0:1");
}

function normalizeLoopbackOrigin(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "http:" || u.username || u.password || u.search || u.hash) return null;
  if (!isLoopbackHost(u.hostname)) return null;
  if (u.pathname !== "/" && u.pathname !== "") return null;
  return u.origin;
}

export function fastSecurityAgentConfigFromEnv(env = process.env) {
  const url = env.DEVMOTER_SECURITY_AGENT_URL?.trim();
  if (!url) return null;
  let token =
    env.DEVMOTER_FAST_SECURITY_AGENT_TOKEN?.trim() ||
    env.DEVMOTER_SECURITY_AGENT_TOKEN?.trim() ||
    "";
  const tokenFile =
    env.DEVMOTER_FAST_SECURITY_AGENT_TOKEN_FILE?.trim() ||
    env.DEVMOTER_SECURITY_AGENT_TOKEN_FILE?.trim() ||
    "";
  if (!token && tokenFile) {
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch {
      token = "";
    }
  }
  const delegateAuth = env.DEVMOTER_SECURITY_AGENT_DELEGATE_AUTH === "1";
  return { url, token, principal: FAST_SECURITY_PRINCIPAL, delegateAuth };
}

export function createFastSecurityAgentBridge(config, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  const nowFn = options.now ?? (() => Date.now());
  const localAuthAudit = options.localAuthAudit ?? null;
  const configured = Boolean(config && config.url);
  const origin = configured ? normalizeLoopbackOrigin(config.url) : null;
  const token = typeof config?.token === "string" && config.token.trim() ? config.token.trim() : null;
  const principal = config?.principal || FAST_SECURITY_PRINCIPAL;
  const delegateAuth = Boolean(config?.delegateAuth);

  async function reqJson(path, { method = "GET", body, headers: extra = {}, bearer = token } = {}) {
    if (!origin) return { ok: false, status: 0, error: "invalid_agent_url", body: null };
    const headers = { accept: "application/json", ...extra };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    let serialized;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      serialized = JSON.stringify(body);
    }
    try {
      const res = await fetchImpl(`${origin}${path}`, {
        method,
        headers,
        body: serialized,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (text.length > MAX_JSON_BYTES) return { ok: false, status: res.status, error: "oversized_response", body: null };
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        return { ok: false, status: res.status, error: "malformed_json", body: null };
      }
      return { ok: res.status >= 200 && res.status < 300, status: res.status, error: null, body: parsed };
    } catch (error) {
      return { ok: false, status: 0, error: error?.name === "TimeoutError" ? "timeout" : "unreachable", body: null };
    }
  }

  return {
    configured,
    delegateAuth,
    principal,
    wrappedModules: F16_WRAPPED_MODULES,

    /** Countermeasure gate (`GET /v1/check`). */
    async checkOperation(op) {
      if (!DEFENDED_OPS.has(op)) return { allowed: false, enforced: true, reason: `unknown_operation:${op}` };
      if (!configured) return { allowed: true, enforced: false, reason: "security_agent_not_configured" };
      const failClosed = (why) => ({ allowed: op === "read", enforced: true, reason: `security_agent_unavailable:${why}` });
      if (!origin) return failClosed("invalid_url");
      if (!token) return failClosed("no_token");
      const qs = new URLSearchParams({ principal, op }).toString();
      const r = await reqJson(`/v1/check?${qs}`);
      if (r.status !== 200 && r.status !== 403) return failClosed(r.error ?? `http_${r.status}`);
      if (typeof r.body?.allowed !== "boolean" || r.body.allowed !== (r.status === 200)) return failClosed("malformed_decision");
      return { allowed: r.body.allowed, enforced: true, reason: String(r.body.reason ?? r.body.error ?? (r.body.allowed ? "allowed" : "denied")) };
    },

    /** F1 Final Authorization Gate (`POST /v1/authorize`), also gating verification-sandbox execution. */
    async authorizeExecution({
      action,
      resource,
      executionId,
      expiresAt,
      subject,
      onBehalfOf,
      expectedPolicyVersion,
    }) {
      const execId = typeof executionId === "string" && executionId.trim() ? executionId.trim() : `fast-${randomUUID()}`;
      const deny = (reason, extra = {}) => ({
        verdict: "deny",
        allowed: false,
        stepUpRequired: false,
        enforced: true,
        authoritative: false,
        reason,
        executionId: execId,
        policyVersion: null,
        ...extra,
      });
      if (!configured) {
        return {
          verdict: "allow",
          allowed: true,
          stepUpRequired: false,
          enforced: false,
          authoritative: false,
          reason: "security_agent_not_configured",
          executionId: execId,
          policyVersion: null,
        };
      }
      if (!origin) return deny("invalid_agent_url");
      if (!token) return deny("missing_service_token");
      const [kind, id] = principal.split(":");
      const payload = {
        subject: subject ?? { kind: kind || "service", id: id || "fast" },
        action,
        resource,
        execution_id: execId,
        expires_at: typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : nowFn() + 60_000,
      };
      if (Array.isArray(onBehalfOf) && onBehalfOf.length > 0) payload.on_behalf_of = onBehalfOf;
      if (typeof expectedPolicyVersion === "number") payload.expected_policy_version = expectedPolicyVersion;
      const r = await reqJson("/v1/authorize", { method: "POST", body: payload });
      if (r.status !== 200 && r.status !== 403) return deny(r.body?.error ?? r.error ?? `http_${r.status}`, { httpStatus: r.status });
      if (!VALID_VERDICTS.has(r.body?.verdict)) return deny("malformed_verdict", { httpStatus: r.status });
      if (r.body.verdict === "allow" && r.status !== 200) return deny("verdict_status_mismatch", { httpStatus: r.status });
      return {
        verdict: r.body.verdict,
        allowed: r.body.verdict === "allow",
        stepUpRequired: r.body.verdict === "step_up",
        enforced: true,
        authoritative: true,
        reason: String(r.body.reason ?? r.body.verdict),
        executionId: String(r.body.execution_id ?? execId),
        policyVersion: typeof r.body.policy_version === "number" ? r.body.policy_version : null,
        httpStatus: r.status,
      };
    },

    /** F16 verification-sandbox contract gate: checks countermeasure + F1 authorize. */
    async authorizeSandboxRun({ sandboxId = "default", executionId, expiresAt } = {}) {
      if (!configured) {
        return { allowed: true, enforced: false, verdict: "allow", reason: "security_agent_not_configured", executionId: executionId || "" };
      }
      const cm = await this.checkOperation("tool_execution");
      if (!cm.allowed) {
        return { allowed: false, enforced: true, verdict: "deny", reason: cm.reason, executionId: executionId || "" };
      }
      return this.authorizeExecution({
        action: "execute",
        resource: { kind: "system_operation", id: `sandbox:${sandboxId}`, module: "fast" },
        executionId,
        expiresAt,
      });
    },

    /** F16 secret-redaction contract wrapper: local FAST redaction + Security Agent broker redaction. */
    async redactForAi(text, localSecrets = []) {
      const locallyRedacted = redactLogText(String(text ?? ""), localSecrets);
      if (!configured) {
        return { ok: true, text: locallyRedacted, redacted: locallyRedacted !== String(text ?? ""), source: "local" };
      }
      const r = await reqJson("/v1/broker/redact", { method: "POST", body: { text: locallyRedacted } });
      if (r.status === 200 && typeof r.body?.text === "string") {
        return {
          ok: true,
          text: r.body.text,
          redacted: r.body.redacted === true || locallyRedacted !== String(text ?? ""),
          source: "security-agent+local",
        };
      }
      return { ok: false, text: null, redacted: false, source: "fail-closed", error: r.body?.error ?? r.error ?? `http_${r.status}` };
    },

    /** F16 secret-store contract wrapper: leased secret use via Security Agent Secret Broker. */
    async useBrokerSecret({ leaseId, secretId, purpose, destination, operation }) {
      if (!configured) return { ok: false, value: null, error: "security_agent_not_configured" };
      const r = await reqJson("/v1/broker/use", {
        method: "POST",
        body: { lease_id: leaseId, secret_id: secretId, purpose, destination, operation },
      });
      if (r.status === 200 && typeof r.body?.value === "string") {
        return { ok: true, value: r.body.value, error: null };
      }
      return { ok: false, value: null, error: r.body?.error ?? r.error ?? `http_${r.status}` };
    },

    /** F16 auth / auth-guard / passkey-auth staged delegation to Security Agent `/v1/auth/*`. */
    async verifyDelegatedSession({ sessionToken, device } = {}) {
      if (!configured || !delegateAuth) return { delegated: false, ok: false, reason: "delegation_disabled" };
      if (!sessionToken || !device) return { delegated: true, ok: false, reason: "session_and_device_required" };
      const r = await reqJson("/v1/auth/session", {
        method: "GET",
        headers: { "x-devmoter-session": sessionToken, "x-devmoter-device": device },
      });
      return r.status === 200
        ? { delegated: true, ok: true, session: r.body }
        : { delegated: true, ok: false, reason: r.body?.error ?? r.error ?? `http_${r.status}` };
    },

    /** F16 auth-audit contract wrapper: preserves local auth-audit and forwards to Security Agent F11. */
    async recordAuthAudit({ method, outcome, local = true, correlationId } = {}) {
      const results = { local: false, securityAgent: false };
      if (localAuthAudit && typeof localAuthAudit.record === "function") {
        try {
          await localAuthAudit.record({ method, outcome, local });
          results.local = true;
        } catch {
          results.local = false;
        }
      }
      if (configured && origin && token) {
        const mappedOutcome = outcome === "success" ? "allow" : "deny";
        const r = await reqJson("/v1/audit/events", {
          method: "POST",
          body: {
            module: "fast",
            operation: `auth.${method || "unknown"}`,
            resource: local ? "auth:local" : "auth:remote",
            outcome: mappedOutcome,
            result: String(outcome || "unknown"),
            ...(correlationId ? { correlation_id: correlationId } : {}),
          },
        });
        results.securityAgent = r.status === 200 || r.status === 201;
      }
      return results;
    },

    /** F2 read-only permissions & proposals. */
    async readPermissions() {
      if (!configured) return { ok: false, data: null, error: "security_agent_not_configured" };
      const r = await reqJson("/v1/permissions/read");
      return r.status === 200 ? { ok: true, data: r.body, error: null } : { ok: false, data: null, error: r.body?.error ?? r.error ?? `http_${r.status}` };
    },

    async proposePermissionChange(proposal) {
      if (!configured) return { ok: false, data: null, error: "security_agent_not_configured" };
      const r = await reqJson("/v1/permissions/proposals", { method: "POST", body: proposal });
      return r.status === 200 ? { ok: true, data: r.body, error: null } : { ok: false, data: null, error: r.body?.error ?? r.error ?? `http_${r.status}` };
    },
  };
}
