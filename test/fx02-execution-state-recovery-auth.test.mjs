import test from "node:test";
import assert from "node:assert/strict";
import {
  CANONICAL_RUN_STATES,
  CONNECTION_STATES,
  TERMINAL_RUN_STATES,
  canTransitionRunState,
  isRunActive,
  isRunTerminal,
  reconcileUnknownRunState,
  toCanonicalRunState,
  transitionRunState
} from "../src/execution-state.mjs";
import {
  EVENT_ENVELOPE_SCHEMA_VERSION,
  createEventStreamTracker,
  validateEventEnvelope
} from "../src/event-recovery.mjs";
import { reconnectDelay, shouldOpenEventSource, shouldScheduleReconnect } from "../src/reconnect-policy.mjs";
import {
  computePayloadDigest,
  createOperationRegistry,
  verifyApprovalGrant
} from "../server/operation-registry.mjs";

function makeEvent(seq, overrides = {}) {
  return {
    schemaVersion: EVENT_ENVELOPE_SCHEMA_VERSION,
    eventId: `evt-${seq}`,
    runId: "run-1",
    sessionId: "sess-1",
    sequence: seq,
    occurredAt: "2026-12-19T09:00:00.000Z",
    kind: "run.progress",
    payload: { step: seq },
    ...overrides
  };
}

test("FX02: canonical run states and connection axis are distinct and terminal is immutable", () => {
  assert.equal(CANONICAL_RUN_STATES.size, 8);
  assert.equal(TERMINAL_RUN_STATES.size, 3);
  assert.equal(CONNECTION_STATES.has("reconnecting"), true);
  assert.equal(CANONICAL_RUN_STATES.has("reconnecting"), false);

  assert.equal(isRunActive("queued"), true);
  assert.equal(isRunActive("running"), true);
  assert.equal(isRunActive("awaiting_approval"), true);
  assert.equal(isRunActive("cancelling"), true);
  assert.equal(isRunActive("unknown"), false);
  assert.equal(isRunTerminal("succeeded"), true);
  assert.equal(isRunTerminal("failed"), true);
  assert.equal(isRunTerminal("cancelled"), true);

  // Concurrent cancel/complete: first terminal wins, reverse transition is rejected
  assert.deepEqual(transitionRunState("running", "succeeded"), { ok: true, state: "succeeded", changed: true });
  assert.equal(transitionRunState("succeeded", "cancelled").ok, false);
  assert.equal(transitionRunState("cancelled", "running").ok, false);
  assert.equal(canTransitionRunState("failed", "running"), false);
  assert.equal(toCanonicalRunState("completed"), "succeeded");
  assert.equal(toCanonicalRunState("interrupted"), "cancelled");
  assert.equal(toCanonicalRunState("waiting_for_approval"), "awaiting_approval");
});

test("FX02: unknown state after restart is resolved only by query and never auto-resends", () => {
  const unknownTransition = transitionRunState("unknown", "running");
  assert.equal(unknownTransition.ok, false);
  assert.equal(unknownTransition.reason, "unknown_requires_query");

  const unresolved = reconcileUnknownRunState("unknown");
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.autoResend, false);

  const resolved = reconcileUnknownRunState("succeeded");
  assert.deepEqual(resolved, { ok: true, state: "succeeded", autoResend: false });
});

test("FX02: 1000-event stream detects gaps, duplicates, and out-of-order events and recovers via snapshot", () => {
  const tracker = createEventStreamTracker();
  let applied = 0;
  let duplicates = 0;
  let gaps = 0;
  let outOfOrder = 0;

  for (let i = 1; i <= 1000; i += 1) {
    if (i === 500) continue; // inject missing event
    const res = tracker.apply(makeEvent(i));
    if (res.status === "applied") applied += 1;
    else if (res.status === "gap") {
      gaps += 1;
      assert.equal(res.needsSnapshot, true);
      // simulate snapshot catch-up to i - 1
      tracker.resetToSnapshot({ cursor: i - 1, seenEventIds: [`evt-${i - 1}`] });
      assert.equal(tracker.apply(makeEvent(i)).status, "applied");
      applied += 1;
    }
    if (i === 250) {
      const dup = tracker.apply(makeEvent(250));
      assert.equal(dup.status, "duplicate");
      duplicates += 1;
    }
    if (i === 750) {
      const ooo = tracker.apply(makeEvent(740, { eventId: "evt-740-late" }));
      assert.equal(ooo.status, "out_of_order");
      outOfOrder += 1;
    }
  }

  assert.equal(applied, 999);
  assert.equal(gaps, 1);
  assert.equal(duplicates, 1);
  assert.equal(outOfOrder, 1);
  assert.equal(tracker.cursor(), 1000);
});

test("FX02: event envelope rejects unknown kind, oversized payload, and excessive depth", () => {
  assert.equal(validateEventEnvelope(makeEvent(1, { kind: "unknown.evil" })).ok, false);
  assert.equal(
    validateEventEnvelope(makeEvent(1, { payload: { blob: "x".repeat(70 * 1024) } })).reason,
    "payload_size_exceeded"
  );
  let deep = { leaf: true };
  for (let i = 0; i < 12; i += 1) deep = { child: deep };
  assert.equal(validateEventEnvelope(makeEvent(1, { payload: deep })).reason, "payload_depth_exceeded");
});

test("FX02: WS disconnect/reconnect backoff is bounded and suppressed while offline", () => {
  assert.equal(shouldScheduleReconnect(false, false), false);
  assert.equal(shouldOpenEventSource(false, false), false);
  assert.equal(reconnectDelay(0), 1000);
  assert.equal(reconnectDelay(10), 15000);
});

test("FX02: scoped operationId binds owner/device/project and rejects payload mismatch", () => {
  const registry = createOperationRegistry({ ttlMs: 60_000, maxEntries: 100 });
  const base = { ownerId: "u1", deviceId: "d1", projectId: "p1", scope: "run.start", operationId: "op-1" };

  const first = registry.claimScoped({ ...base, payload: { prompt: "hello" }, now: 1000 });
  assert.equal(first.ok, true);
  assert.equal(first.status, "claimed");

  // Same ID, same payload -> idempotent duplicate
  const dup = registry.claimScoped({ ...base, payload: { prompt: "hello" }, now: 1001 });
  assert.equal(dup.ok, true);
  assert.equal(dup.status, "duplicate");

  // Same ID, different payload -> conflict
  const conflict = registry.claimScoped({ ...base, payload: { prompt: "evil" }, now: 1002 });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.reason, "payload_mismatch");

  // Different device / project -> separate scope
  assert.equal(registry.claimScoped({ ...base, deviceId: "d2", payload: { prompt: "other" }, now: 1003 }).status, "claimed");
  assert.equal(registry.claimScoped({ ...base, projectId: "p2", payload: { prompt: "other" }, now: 1004 }).status, "claimed");
  assert.equal(registry.claimScoped({ scope: "run.start", operationId: "op-2" }).reason, "missing_binding");
});

test("FX02: server approval verification fails closed on expiry, cancel, mismatch, or reuse", () => {
  const used = new Set();
  const contentDigest = computePayloadDigest({ command: "npm test" });
  const grant = {
    grantId: "g-1",
    ownerId: "u1",
    deviceId: "d1",
    projectId: "p1",
    runId: "run-1",
    contentDigest,
    expiresAt: 5000,
    cancelled: false,
    consumed: false
  };
  const ctx = { ownerId: "u1", deviceId: "d1", projectId: "p1", runId: "run-1", contentDigest, now: 1000, usedGrantIds: used };

  assert.equal(verifyApprovalGrant(grant, { ...ctx, now: 5000 }).reason, "grant_expired");
  assert.equal(verifyApprovalGrant({ ...grant, cancelled: true }, ctx).reason, "grant_cancelled");
  assert.equal(verifyApprovalGrant(grant, { ...ctx, ownerId: "u2" }).reason, "owner_mismatch");
  assert.equal(verifyApprovalGrant(grant, { ...ctx, deviceId: "d2" }).reason, "device_mismatch");
  assert.equal(verifyApprovalGrant(grant, { ...ctx, projectId: "p2" }).reason, "project_mismatch");
  assert.equal(verifyApprovalGrant(grant, { ...ctx, contentDigest: "deadbeef" }).reason, "content_digest_mismatch");

  assert.equal(verifyApprovalGrant(grant, ctx).ok, true);
  // One-time use: second attempt fails closed
  assert.equal(verifyApprovalGrant(grant, ctx).reason, "grant_already_used");
});
