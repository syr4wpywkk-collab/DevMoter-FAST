import test from "node:test";
import assert from "node:assert/strict";
import { projectPendingApprovals, declineDelegatedApproval, parseDecline, inspectApprovalSafety, acceptDelegatedApproval, fullCommandReview } from "../server/home-chat-approval.mjs";

const record = (threadId = "thread-1", turnId = "turn-1") => ({ id: 7, method: "item/commandExecution/requestApproval", params: { threadId, turnId, command: "test-command", secret: "never-return" } });
const ticket = "dsachat_" + "a".repeat(64);
test("preview is restricted to the exact turn, bounded and redacted", () => {
  const request = record();
  const requests = new Map([["7", request], ["8", record("other")], ["9", record("thread-1", "other")]]);
  const preview = projectPendingApprovals(requests, "thread-1", "turn-1", () => "[redacted]");
  assert.equal(preview.length, 1);
  assert.equal(preview[0].description, "[redacted]");
  assert.match(preview[0].approvalId, /^[0-9a-f]{64}$/);
  assert.equal(projectPendingApprovals(requests, "thread-1", "turn-1", String)[0].approvalId, preview[0].approvalId);
  assert.doesNotMatch(JSON.stringify(preview), /never-return/);
});
test("decline is exact, one instance, no acceptance or automatic retry", async () => {
  const request = record();
  const requests = new Map([["7", request]]);
  const [preview] = projectPendingApprovals(requests, "thread-1", "turn-1", String);
  const input = { version: 1, backend: "codex", action: "decline-approval", threadId: "thread-1", turnId: "turn-1", approvalId: preview.approvalId, ticket };
  const calls = [];
  const deps = { requests, authorize: async () => true, decline: (id, decision) => { calls.push([id, decision]); requests.delete(String(id)); } };
  assert.equal(parseDecline({ ...input, action: "accept-approval" }), null);
  assert.equal(parseDecline({ ...input, decision: "accept" }), null);
  assert.equal((await declineDelegatedApproval(input, { ...deps, authorize: async () => false })).status, 403);
  assert.equal(calls.length, 0);
  requests.set("7", record());
  assert.equal((await declineDelegatedApproval(input, deps)).status, 409);
  assert.equal(calls.length, 0);
  const [newPreview] = projectPendingApprovals(requests, "thread-1", "turn-1", String);
  const next = { ...input, approvalId: newPreview.approvalId };
  assert.equal((await declineDelegatedApproval(next, deps)).status, 200);
  assert.deepEqual(calls, [[7, "decline"]]);
  assert.equal((await declineDelegatedApproval(next, deps)).status, 409);
});

test("safety checks original request, records once and never grants approval", () => {
  const request = record();
  let records = 0;
  let paused = false;
  const safety = {
    loopDetector: {
      record: (run, action) => { records++; assert.equal(run, "codex-home:thread-1"); assert.equal(action.action, "test-command"); },
      inspect: () => ({ paused })
    },
    scanCommand: command => { assert.equal(command, "test-command"); return { dangerous: true }; }
  };
  assert.equal(inspectApprovalSafety(request, safety), "high-risk");
  assert.equal(inspectApprovalSafety(request, safety), "high-risk");
  assert.equal(records, 1);
  paused = true;
  assert.equal(inspectApprovalSafety(request, safety), "loop-paused");
  assert.equal(inspectApprovalSafety(request, null), "unavailable");
  assert.equal(inspectApprovalSafety({ ...request, params: { ...request.params, command: "" } }, safety), "unavailable");
});
test("ordinary advisory scan still requires manual review", () => {
  const safety = { loopDetector: { record: () => {}, inspect: () => ({ paused: false }) }, scanCommand: () => ({ dangerous: false }) };
  assert.equal(inspectApprovalSafety(record(), safety), "review-required");
});

test("one-time accept requires full unredacted command context and rechecks after policy", async () => {
  const request = record();
  request.params = { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", command: "npm test", cwd: "/workspace/project", reason: "tests" };
  const safety = { loopDetector: { record: () => {}, inspect: () => ({ paused: false }) }, scanCommand: () => ({ dangerous: false }) };
  const requests = new Map([["7", request]]);
  const preview = projectPendingApprovals(requests, "thread-1", "turn-1", String, safety, true)[0];
  assert.deepEqual(preview.review, { command: "npm test", cwd: "/workspace/project", reason: "tests", itemId: "item-1" });
  const input = { version: 1, backend: "codex", action: "accept-approval", threadId: "thread-1", turnId: "turn-1", approvalId: preview.approvalId, ticket };
  const calls = [];
  const deps = { requests, authorize: async () => true, safety, redact: String, checkExecution: async () => {}, accept: (id, decision) => { calls.push([id, decision]); requests.delete(String(id)); } };
  assert.equal((await acceptDelegatedApproval(input, { ...deps, authorize: async () => false })).status, 403);
  assert.equal((await acceptDelegatedApproval(input, { ...deps, checkExecution: async () => { throw Error("blocked"); } })).status, 503);
  assert.equal((await acceptDelegatedApproval(input, { ...deps, checkExecution: async () => { request.params.command = "changed"; } })).status, 409);
  assert.equal(calls.length, 0);
  request.params.command = "npm test";
  const refreshed = projectPendingApprovals(requests, "thread-1", "turn-1", String, safety, true)[0];
  assert.notEqual(refreshed.approvalId, preview.approvalId);
  assert.equal((await acceptDelegatedApproval({ ...input, approvalId: refreshed.approvalId }, deps)).status, 200);
  assert.deepEqual(calls, [[7, "accept"]]);
  assert.equal(fullCommandReview({ ...request, params: { ...request.params, additionalPermissions: { network: true } } }, String), null);
  assert.equal(fullCommandReview(request, () => "[redacted]"), null);
  assert.equal(fullCommandReview({ ...request, method: "item/fileChange/requestApproval" }, String), null);
});
