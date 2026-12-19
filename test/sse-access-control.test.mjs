import assert from "node:assert/strict";
import test from "node:test";
import {
  canDeliverCodexEvent,
  canDeliverOpenCodeEvent,
  createSseScope,
  createSseSubscriptionManager,
  isScopeRevoked
} from "../server/sse-access-control.mjs";

test("OpenCode SSE restricts events by principal, project, and session", () => {
  const scope = createSseScope({
    principalId: "user-a",
    allowedProjects: ["proj-1"],
    allowedSessions: ["sess-1"]
  });

  // Matching event passes
  assert.equal(
    canDeliverOpenCodeEvent(scope, {
      type: "message.part.updated",
      properties: { principalId: "user-a", projectID: "proj-1", sessionID: "sess-1" }
    }),
    true
  );

  // Different principal blocked
  assert.equal(
    canDeliverOpenCodeEvent(scope, {
      type: "message.part.updated",
      properties: { principalId: "user-b", projectID: "proj-1", sessionID: "sess-1" }
    }),
    false
  );

  // Different project blocked
  assert.equal(
    canDeliverOpenCodeEvent(scope, {
      type: "message.part.updated",
      properties: { principalId: "user-a", projectID: "proj-2", sessionID: "sess-1" }
    }),
    false
  );

  // Different session blocked
  assert.equal(
    canDeliverOpenCodeEvent(scope, {
      type: "message.part.updated",
      properties: { principalId: "user-a", projectID: "proj-1", sessionID: "sess-2" }
    }),
    false
  );

  // Unscoped subscriber fails closed for principal-tagged event
  const unscoped = createSseScope();
  assert.equal(
    canDeliverOpenCodeEvent(unscoped, {
      type: "message.part.updated",
      properties: { principalId: "user-a", sessionID: "sess-1" }
    }),
    false
  );
  // Unscoped subscriber still receives unscoped legacy event
  assert.equal(
    canDeliverOpenCodeEvent(unscoped, {
      type: "message.part.updated",
      properties: { sessionID: "sess-1" }
    }),
    true
  );
});

test("Codex SSE restricts notifications and approval requests by principal and thread", () => {
  const scopeA = createSseScope({
    principalId: "user-a",
    allowedThreads: ["thread-1"]
  });

  // Matching notification & server-request pass
  assert.equal(
    canDeliverCodexEvent(scopeA, "notification", {
      params: { principalId: "user-a", threadId: "thread-1" }
    }),
    true
  );
  assert.equal(
    canDeliverCodexEvent(scopeA, "server-request", {
      id: "req-1",
      params: { principalId: "user-a", threadId: "thread-1" }
    }),
    true
  );

  // Another thread's notification or approval request is blocked
  assert.equal(
    canDeliverCodexEvent(scopeA, "notification", {
      params: { principalId: "user-a", threadId: "thread-2" }
    }),
    false
  );
  assert.equal(
    canDeliverCodexEvent(scopeA, "server-request", {
      id: "req-2",
      params: { principalId: "user-a", threadId: "thread-2" }
    }),
    false
  );

  // Another principal's event is blocked
  assert.equal(
    canDeliverCodexEvent(scopeA, "server-request", {
      id: "req-3",
      params: { principalId: "user-b", threadId: "thread-1" }
    }),
    false
  );

  // Thread-scoped subscriber fails closed on approval request without threadId
  assert.equal(
    canDeliverCodexEvent(scopeA, "server-request", {
      id: "req-4",
      params: { principalId: "user-a" }
    }),
    false
  );

  // Lifecycle events are allowed until revoked
  assert.equal(canDeliverCodexEvent(scopeA, "ready", { online: true }), true);
});

test("SSE subscription manager disconnects and blocks delivery on revocation", () => {
  const manager = createSseSubscriptionManager();
  let closedA = 0;
  let closedB = 0;
  const scopeA = createSseScope({ principalId: "user-a", allowedSessions: ["sess-a"] });
  const scopeB = createSseScope({ principalId: "user-b", allowedSessions: ["sess-b"] });

  manager.register({ scope: scopeA, sessionId: "auth-a", close: () => { closedA += 1; } });
  manager.register({ scope: scopeB, sessionId: "auth-b", close: () => { closedB += 1; } });
  assert.equal(manager.size(), 2);

  // Revoke principal A only
  assert.equal(manager.revokePrincipal("user-a"), 1);
  assert.equal(closedA, 1);
  assert.equal(closedB, 0);
  assert.equal(isScopeRevoked(scopeA), true);
  assert.equal(isScopeRevoked(scopeB), false);
  assert.equal(canDeliverOpenCodeEvent(scopeA, { type: "session.idle", properties: { sessionID: "sess-a" } }), false);
  assert.equal(canDeliverCodexEvent(scopeA, "ready", { online: true }), false);

  // Revoke session B
  assert.equal(manager.revokeSession("auth-b"), 1);
  assert.equal(closedB, 1);
  assert.equal(isScopeRevoked(scopeB), true);
  assert.equal(manager.size(), 0);
});
