// Antigravity Security Agent pre-execution authorization, secret-redacted audit,
// and independent Sentinel monitoring / emergency-stop interface (AG-20).
//
// Constraints:
// - The independent Sentinel implementation is NOT embedded in the OS; this
//   module only defines the external interface contract.
// - Disabled by default (opt-in) until AG-01 is complete and a Security Agent
//   bridge or Sentinel hook is explicitly supplied.
// - Fails closed when configured and authorization/stop checks deny or fail.

import { randomUUID } from "node:crypto";
import { redactLogText } from "./secret-redaction.mjs";

export const ANTIGRAVITY_SECURITY_PRINCIPAL = "agent:antigravity";

const DEFAULT_SENSITIVE_KEY = /(?:^|[_-])(secret|token|password|passwd|api[_-]?key|apikey|authorization|cookie|credential|private[_-]?key|bearer)(?:$|[_-])/i;

/**
 * Recursively redact secrets from an audit payload without mutating the input.
 * Uses `redactLogText` from `secret-redaction.mjs` for string values and masks
 * values under sensitive object keys.
 */
export function redactAuditValue(value, localSecrets = [], depth = 0) {
  if (depth > 8) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactLogText(value, localSecrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactAuditValue(item, localSecrets, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (DEFAULT_SENSITIVE_KEY.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactAuditValue(v, localSecrets, depth + 1);
      }
    }
    return out;
  }
  return redactLogText(String(value), localSecrets);
}

/**
 * Lightweight emergency-stop controller that an independent Sentinel process
 * can signal into without embedding Sentinel logic inside the OS.
 */
export function createEmergencyStopController() {
  let stopped = false;
  let reason = "";
  let triggeredAt = null;
  const listeners = new Set();

  return {
    isStopped() {
      return stopped;
    },
    status() {
      return { stopped, reason, triggeredAt };
    },
    trigger(stopReason = "sentinel_emergency_stop") {
      if (stopped) return this.status();
      stopped = true;
      reason = String(stopReason || "sentinel_emergency_stop");
      triggeredAt = new Date().toISOString();
      const snapshot = this.status();
      for (const fn of listeners) {
        try {
          fn(snapshot);
        } catch {
          // Listener errors must never block the emergency stop.
        }
      }
      return snapshot;
    },
    clear() {
      stopped = false;
      reason = "";
      triggeredAt = null;
      return this.status();
    },
    onStop(listener) {
      if (typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * Create the Antigravity security coordinator connecting:
 *   1. `securityBridge` (`createFastSecurityAgentBridge`) for pre-execution authz
 *   2. `defenseGate` (`createDefenseGate`) optional fallback countermeasure check
 *   3. `sentinel` external monitoring & emergency-stop interface
 *   4. `auditSink` optional callback for secret-redacted audit events
 */
export function createAntigravitySecurityCoordinator({
  enabled = false,
  securityBridge = null,
  defenseGate = null,
  sentinel = null,
  auditSink = null,
  emergencyStop = createEmergencyStopController(),
  localSecrets = [],
  failClosedOnSentinelError = true,
  now = () => new Date().toISOString(),
} = {}) {
  async function emitAudit(event) {
    const safeEvent = redactAuditValue(
      {
        timestamp: now(),
        principal: ANTIGRAVITY_SECURITY_PRINCIPAL,
        ...event,
      },
      localSecrets
    );

    if (typeof auditSink === "function") {
      try {
        await auditSink(safeEvent);
      } catch {
        // Audit sink failures are isolated from control flow.
      }
    }

    if (sentinel && typeof sentinel.reportEvent === "function") {
      try {
        await sentinel.reportEvent(safeEvent);
      } catch {
        // Independent Sentinel reporting errors must not crash the OS.
      }
    }

    if (securityBridge && typeof securityBridge.recordAuthAudit === "function") {
      try {
        await securityBridge.recordAuthAudit({
          method: `antigravity.${safeEvent.eventType || "unknown"}`,
          outcome: safeEvent.outcome === "allow" ? "success" : "failure",
          local: true,
          correlationId: safeEvent.executionId,
        });
      } catch {
        // Forwarding errors are isolated.
      }
    }

    return safeEvent;
  }

  async function checkEmergencyStop(context = {}) {
    if (emergencyStop?.isStopped()) {
      const status = emergencyStop.status();
      return { stopped: true, reason: status.reason || "sentinel_emergency_stop" };
    }
    if (sentinel && typeof sentinel.isEmergencyStopped === "function") {
      try {
        const res = await sentinel.isEmergencyStopped(context);
        if (res === true) return { stopped: true, reason: "sentinel_emergency_stop" };
        if (res && typeof res === "object" && res.stopped === true) {
          return { stopped: true, reason: String(res.reason || "sentinel_emergency_stop") };
        }
      } catch (err) {
        if (failClosedOnSentinelError) {
          return {
            stopped: true,
            reason: `sentinel_check_failed:${err?.message || "unknown"}`,
          };
        }
      }
    }
    return { stopped: false, reason: "" };
  }

  async function authorizeRun({
    action = "execute",
    resource = { kind: "system_operation", id: "antigravity:run", module: "fast" },
    executionId = `agy-${randomUUID()}`,
    expiresAt,
    metadata = {},
  } = {}) {
    const stop = await checkEmergencyStop({ action, resource, executionId });
    if (stop.stopped) {
      const safeReason = redactLogText(stop.reason, localSecrets);
      const decision = {
        allowed: false,
        verdict: "deny",
        code: "SENTINEL_EMERGENCY_STOP",
        reason: safeReason,
        executionId,
        enforced: true,
      };
      await emitAudit({
        eventType: "emergency_stop",
        outcome: "deny",
        executionId,
        action,
        resource,
        reason: safeReason,
        metadata,
      });
      return decision;
    }

    if (!enabled) {
      const decision = {
        allowed: true,
        verdict: "allow",
        code: "DISABLED",
        reason: "antigravity_security_not_enabled",
        executionId,
        enforced: false,
      };
      await emitAudit({
        eventType: "pre_authorize",
        outcome: "allow",
        executionId,
        action,
        resource,
        reason: decision.reason,
        metadata,
      });
      return decision;
    }

    if (securityBridge) {
      if (typeof securityBridge.checkOperation === "function") {
        const cm = await securityBridge.checkOperation("tool_execution");
        if (!cm?.allowed) {
          const safeReason = redactLogText(cm?.reason || "countermeasure_denied", localSecrets);
          const decision = {
            allowed: false,
            verdict: "deny",
            code: "SECURITY_AGENT_DENIED",
            reason: safeReason,
            executionId,
            enforced: true,
          };
          await emitAudit({
            eventType: "denied",
            outcome: "deny",
            executionId,
            action,
            resource,
            reason: safeReason,
            metadata,
          });
          return decision;
        }
      }

      if (typeof securityBridge.authorizeExecution === "function") {
        const authz = await securityBridge.authorizeExecution({
          action,
          resource,
          executionId,
          expiresAt,
        });
        if (!authz?.allowed) {
          const safeReason = redactLogText(authz?.reason || authz?.verdict || "unauthorized", localSecrets);
          const decision = {
            allowed: false,
            verdict: authz?.verdict || "deny",
            code: authz?.stepUpRequired ? "SECURITY_AGENT_STEP_UP" : "SECURITY_AGENT_DENIED",
            reason: safeReason,
            executionId: authz?.executionId || executionId,
            enforced: true,
          };
          await emitAudit({
            eventType: "denied",
            outcome: "deny",
            executionId: decision.executionId,
            action,
            resource,
            reason: safeReason,
            metadata,
          });
          return decision;
        }
        const safeReason = redactLogText(authz?.reason || "allowed", localSecrets);
        const decision = {
          allowed: true,
          verdict: "allow",
          code: "ALLOWED",
          reason: safeReason,
          executionId: authz?.executionId || executionId,
          enforced: true,
        };
        await emitAudit({
          eventType: "authorized",
          outcome: "allow",
          executionId: decision.executionId,
          action,
          resource,
          reason: safeReason,
          metadata,
        });
        return decision;
      }
    }

    if (defenseGate && typeof defenseGate.check === "function") {
      const gateDecision = await defenseGate.check(ANTIGRAVITY_SECURITY_PRINCIPAL, "tool_execution");
      if (!gateDecision?.allowed) {
        const safeReason = redactLogText(gateDecision?.reason || "defense_gate_denied", localSecrets);
        const decision = {
          allowed: false,
          verdict: "deny",
          code: "SECURITY_AGENT_DENIED",
          reason: safeReason,
          executionId,
          enforced: true,
        };
        await emitAudit({
          eventType: "denied",
          outcome: "deny",
          executionId,
          action,
          resource,
          reason: safeReason,
          metadata,
        });
        return decision;
      }
    }

    // Enabled with no security bridge or gate configured: fail closed.
    const decision = {
      allowed: false,
      verdict: "deny",
      code: "SECURITY_AGENT_UNCONFIGURED",
      reason: "security_agent_required_but_unconfigured",
      executionId,
      enforced: true,
    };
    await emitAudit({
      eventType: "denied",
      outcome: "deny",
      executionId,
      action,
      resource,
      reason: decision.reason,
      metadata,
    });
    return decision;
  }

  /**
   * Execute `fn` only after passing Sentinel emergency-stop and Security Agent
   * pre-execution authorization. Throws a 403 error if denied.
   */
  async function runGuarded(options, fn) {
    const decision = await authorizeRun(options);
    if (!decision.allowed) {
      const err = new Error(`Antigravity execution blocked (${decision.code}): ${decision.reason}`);
      err.statusCode = 403;
      err.status = 403;
      err.code = decision.code;
      err.decision = decision;
      throw err;
    }

    try {
      const result = await fn({ executionId: decision.executionId, emergencyStop });
      await emitAudit({
        eventType: "completed",
        outcome: "allow",
        executionId: decision.executionId,
        action: options?.action || "execute",
        resource: options?.resource || { kind: "system_operation", id: "antigravity:run", module: "fast" },
        reason: "completed",
        metadata: options?.metadata || {},
      });
      return result;
    } catch (error) {
      await emitAudit({
        eventType: "failed",
        outcome: "deny",
        executionId: decision.executionId,
        action: options?.action || "execute",
        resource: options?.resource || { kind: "system_operation", id: "antigravity:run", module: "fast" },
        reason: error?.message || "execution_failed",
        metadata: options?.metadata || {},
      });
      throw error;
    }
  }

  return {
    enabled,
    emergencyStop,
    authorizeRun,
    runGuarded,
    emitAudit,
    checkEmergencyStop,
  };
}
