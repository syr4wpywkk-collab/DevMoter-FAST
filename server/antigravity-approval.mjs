// AG-10: Antigravity tool execution & approval gate.
//
// Enforces policy and explicit official approval before executing any tool.
// Uncontrollable permission-bypass flags and disabled tools are rejected.
// Unapproved, denied, and timed-out requests never invoke the executor.

export const ANTIGRAVITY_APPROVAL_TIMEOUT_MS = 30_000;

export const UNCONTROLLABLE_FLAGS = Object.freeze([
  "--dangerously-skip-permissions"
]);

function normalizeToolName(value) {
  if (typeof value !== "string") return "";
  return value.trim();
}

export function evaluateAntigravityToolPolicy({
  toolName,
  args = [],
  disabledTools = []
} = {}) {
  const name = normalizeToolName(toolName);
  if (!name) {
    return { allowed: false, reason: "invalid_tool", status: 400 };
  }

  const argList = Array.isArray(args) ? args.map(String) : [];
  if (argList.some(flag => UNCONTROLLABLE_FLAGS.includes(flag))) {
    return { allowed: false, reason: "permission_bypass_blocked", status: 403 };
  }

  const blocked = new Set(
    (Array.isArray(disabledTools) ? disabledTools : []).map(normalizeToolName).filter(Boolean)
  );
  if (blocked.has(name)) {
    return { allowed: false, reason: "tool_disabled", status: 403 };
  }

  return { allowed: true, reason: "policy_ok", status: 200 };
}

export async function requestAntigravityApproval({
  request,
  approver,
  timeoutMs = ANTIGRAVITY_APPROVAL_TIMEOUT_MS
} = {}) {
  if (typeof approver !== "function") {
    return { decision: "unapproved", reason: "no_approver" };
  }

  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : ANTIGRAVITY_APPROVAL_TIMEOUT_MS;

  const controller = new AbortController();
  let timer;
  let settled = false;

  const timeoutPromise = new Promise(resolve => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      resolve({ decision: "timeout", reason: "approval_timeout" });
    }, effectiveTimeout);
    timer.unref?.();
  });

  const approvalPromise = Promise.resolve()
    .then(() => approver(request, { signal: controller.signal }))
    .then(result => {
      if (settled) return null;
      settled = true;
      if (result === true || result?.approved === true) {
        return { decision: "approved", reason: result?.reason || "approved" };
      }
      if (result === false || result?.approved === false) {
        return { decision: "denied", reason: result?.reason || "approval_denied" };
      }
      return { decision: "unapproved", reason: "approval_missing" };
    })
    .catch(() => {
      if (settled) return null;
      settled = true;
      return { decision: "denied", reason: "approver_error" };
    });

  try {
    const outcome = await Promise.race([approvalPromise, timeoutPromise]);
    return outcome || { decision: "timeout", reason: "approval_timeout" };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeAntigravityToolWithApproval({
  toolName,
  args = [],
  disabledTools = [],
  approver,
  timeoutMs = ANTIGRAVITY_APPROVAL_TIMEOUT_MS,
  execute
} = {}) {
  const policy = evaluateAntigravityToolPolicy({ toolName, args, disabledTools });
  if (!policy.allowed) {
    return {
      executed: false,
      decision: "denied",
      reason: policy.reason,
      status: policy.status
    };
  }

  const name = normalizeToolName(toolName);
  const argList = Array.isArray(args) ? args.map(String) : [];

  const approval = await requestAntigravityApproval({
    request: { toolName: name, args: argList },
    approver,
    timeoutMs
  });

  if (approval.decision !== "approved") {
    return {
      executed: false,
      decision: approval.decision,
      reason: approval.reason,
      status: approval.decision === "timeout" ? 504 : 403
    };
  }

  if (typeof execute !== "function") {
    return {
      executed: false,
      decision: "denied",
      reason: "no_executor",
      status: 500
    };
  }

  const result = await execute({ toolName: name, args: argList });
  return {
    executed: true,
    decision: "approved",
    reason: approval.reason,
    status: 200,
    result
  };
}
