import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateAntigravityToolPolicy,
  executeAntigravityToolWithApproval,
  requestAntigravityApproval
} from "../server/antigravity-approval.mjs";

test("evaluateAntigravityToolPolicy blocks bypass flags, disabled tools, and empty names", () => {
  assert.deepEqual(evaluateAntigravityToolPolicy({ toolName: "read_file", args: ["a.txt"] }), {
    allowed: true,
    reason: "policy_ok",
    status: 200
  });
  assert.deepEqual(evaluateAntigravityToolPolicy({ toolName: "" }), {
    allowed: false,
    reason: "invalid_tool",
    status: 400
  });
  assert.deepEqual(
    evaluateAntigravityToolPolicy({ toolName: "run_command", args: ["--dangerously-skip-permissions"] }),
    { allowed: false, reason: "permission_bypass_blocked", status: 403 }
  );
  assert.deepEqual(
    evaluateAntigravityToolPolicy({ toolName: "unsafe_tool", disabledTools: ["unsafe_tool"] }),
    { allowed: false, reason: "tool_disabled", status: 403 }
  );
});

test("unapproved request produces no side effects", async () => {
  let sideEffects = 0;
  const missingApprover = await executeAntigravityToolWithApproval({
    toolName: "write_file",
    args: ["out.txt"],
    execute: async () => { sideEffects += 1; }
  });
  assert.equal(missingApprover.executed, false);
  assert.equal(missingApprover.decision, "unapproved");
  assert.equal(missingApprover.status, 403);

  const ambiguous = await executeAntigravityToolWithApproval({
    toolName: "write_file",
    args: ["out.txt"],
    approver: async () => null,
    execute: async () => { sideEffects += 1; }
  });
  assert.equal(ambiguous.executed, false);
  assert.equal(ambiguous.decision, "unapproved");
  assert.equal(sideEffects, 0);
});

test("denied request and approver error produce no side effects", async () => {
  let sideEffects = 0;
  const denied = await executeAntigravityToolWithApproval({
    toolName: "run_command",
    args: ["ls"],
    approver: async () => ({ approved: false, reason: "user_rejected" }),
    execute: async () => { sideEffects += 1; }
  });
  assert.equal(denied.executed, false);
  assert.equal(denied.decision, "denied");
  assert.equal(denied.reason, "user_rejected");
  assert.equal(denied.status, 403);

  const errored = await executeAntigravityToolWithApproval({
    toolName: "run_command",
    args: ["ls"],
    approver: async () => { throw new Error("boom"); },
    execute: async () => { sideEffects += 1; }
  });
  assert.equal(errored.executed, false);
  assert.equal(errored.decision, "denied");
  assert.equal(errored.reason, "approver_error");
  assert.equal(sideEffects, 0);
});

test("timed out approval aborts and produces no side effects", async () => {
  let sideEffects = 0;
  let aborted = false;
  const res = await executeAntigravityToolWithApproval({
    toolName: "run_command",
    args: ["echo", "hi"],
    timeoutMs: 25,
    approver: (_req, { signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      setTimeout(() => resolve({ approved: true }), 200);
    }),
    execute: async () => { sideEffects += 1; return "ok"; }
  });
  assert.equal(res.executed, false);
  assert.equal(res.decision, "timeout");
  assert.equal(res.status, 504);
  assert.equal(aborted, true);
  assert.equal(sideEffects, 0);
});

test("policy rejection skips both approver and executor", async () => {
  let approverCalled = false;
  let sideEffects = 0;
  const res = await executeAntigravityToolWithApproval({
    toolName: "run_command",
    args: ["--dangerously-skip-permissions"],
    approver: async () => { approverCalled = true; return { approved: true }; },
    execute: async () => { sideEffects += 1; }
  });
  assert.equal(res.executed, false);
  assert.equal(res.reason, "permission_bypass_blocked");
  assert.equal(approverCalled, false);
  assert.equal(sideEffects, 0);
});

test("approved request executes once and returns result", async () => {
  let sideEffects = 0;
  const res = await executeAntigravityToolWithApproval({
    toolName: "read_file",
    args: ["README.md"],
    approver: async req => {
      assert.deepEqual(req, { toolName: "read_file", args: ["README.md"] });
      return { approved: true, reason: "user_approved" };
    },
    execute: async ({ toolName, args }) => {
      sideEffects += 1;
      return `${toolName}:${args.join(",")}`;
    }
  });
  assert.equal(res.executed, true);
  assert.equal(res.decision, "approved");
  assert.equal(res.status, 200);
  assert.equal(res.result, "read_file:README.md");
  assert.equal(sideEffects, 1);

  const direct = await requestAntigravityApproval({ request: { toolName: "x", args: [] }, approver: () => true });
  assert.deepEqual(direct, { decision: "approved", reason: "approved" });
});
