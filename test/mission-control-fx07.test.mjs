import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSessionTelemetry,
  filterByOwner,
  buildBoundedGraphPage,
  createBoundedTaskQueue
} from "../src/mission-control-fx07.mjs";

test("normalizeSessionTelemetry never replaces missing metrics with 0", () => {
  const missing = normalizeSessionTelemetry({ id: "s1", ownerId: "u1", status: "running" });
  assert.equal(missing.progress, null);
  assert.equal(missing.tokens, null);
  assert.equal(missing.durationMs, null);
  assert.equal(missing.costUsd, null);
  assert.equal(missing.failureReason, null);
  assert.equal(missing.waitingForApproval, false);

  const present = normalizeSessionTelemetry({
    id: "s2",
    ownerId: "u1",
    status: "waiting_for_approval",
    progress: 120,
    tokens: 0,
    durationMs: 4200,
    costUsd: 0.012,
    error: "awaiting tool approval"
  });
  assert.equal(present.progress, 100);
  assert.equal(present.tokens, 0);
  assert.equal(present.durationMs, 4200);
  assert.equal(present.costUsd, 0.012);
  assert.equal(present.waitingForApproval, true);
  assert.equal(present.failureReason, "awaiting tool approval");
});

test("filterByOwner and buildBoundedGraphPage hide other owners' data", () => {
  const nodes = [
    { id: "n1", label: "A", ownerId: "owner-a", status: "running", approveAction: "POST /approve" },
    { id: "n2", label: "B", ownerId: "owner-b", status: "running" },
    { id: "n3", label: "No owner", status: "running" }
  ];
  const edges = [
    { id: "e1", source: "n1", target: "n2", ownerId: "owner-a" },
    { id: "e2", source: "n2", target: "n3", ownerId: "owner-b" }
  ];

  assert.equal(filterByOwner(nodes, "owner-a").length, 1);

  const page = buildBoundedGraphPage({ nodes, edges }, { ownerId: "owner-a" });
  assert.equal(page.readOnly, true);
  assert.equal(page.nodes.length, 1);
  assert.equal(page.nodes[0].id, "n1");
  assert.equal("approveAction" in page.nodes[0], false);
  assert.equal(page.edges.length, 0);
});

test("buildBoundedGraphPage caps and paginates a 1000-node / 5000-edge fixture", () => {
  const nodes = Array.from({ length: 1000 }, (_, i) => ({
    id: `n-${i}`,
    label: `Node ${i}`,
    ownerId: "owner-1",
    status: i % 10 === 0 ? "waiting_for_approval" : "running"
  }));
  const edges = Array.from({ length: 5000 }, (_, i) => ({
    id: `e-${i}`,
    source: `n-${i % 1000}`,
    target: `n-${(i + 1 + Math.floor(i / 1000)) % 1000}`,
    ownerId: "owner-1"
  }));

  const page1 = buildBoundedGraphPage(
    { nodes, edges },
    { ownerId: "owner-1", page: 1, pageSize: 100, maxNodes: 200, maxEdges: 300 }
  );

  assert.equal(page1.readOnly, true);
  assert.equal(page1.totalNodes, 1000);
  assert.equal(page1.totalEdges, 5000);
  assert.equal(page1.totalPages, 10);
  assert.equal(page1.nodes.length, 100);
  assert.equal(page1.truncatedNodes, true);
  assert.equal(page1.collapsedNodeCount, 900);
  assert.ok(page1.edges.length <= 300);
});

test("createBoundedTaskQueue rejects on saturation with retryable=true", async () => {
  const queue = createBoundedTaskQueue({ maxConcurrency: 1, maxQueueSize: 1, timeoutMs: 500 });
  let releaseFirst;
  const firstDeferred = new Promise(r => { releaseFirst = r; });
  const first = queue.enqueue("t1", () => firstDeferred);
  const second = queue.enqueue("t2", () => "ok");
  const third = queue.enqueue("t3", () => "overflow");

  assert.equal(first.accepted, true);
  assert.equal(second.accepted, true);
  assert.equal(third.accepted, false);
  assert.equal(third.code, "queue_full");
  assert.equal(third.retryable, true);

  releaseFirst("done");
  assert.deepEqual(await first.promise, { ok: true, id: "t1", value: "done" });
  assert.deepEqual(await second.promise, { ok: true, id: "t2", value: "ok" });
  assert.equal(queue.stats().active, 0);
  assert.equal(queue.stats().pending, 0);
});

test("createBoundedTaskQueue releases worker slot on error, cancel, timeout, and reset", async () => {
  const queue = createBoundedTaskQueue({ maxConcurrency: 1, maxQueueSize: 4, timeoutMs: 40 });

  // Worker abnormal error
  const errTask = queue.enqueue("err", () => { throw new Error("boom"); });
  const errOutcome = await errTask.promise;
  assert.equal(errOutcome.ok, false);
  assert.equal(errOutcome.code, "worker_error");
  assert.equal(queue.stats().active, 0);

  // Timeout
  const slowTask = queue.enqueue("slow", () => new Promise(() => {}));
  const slowOutcome = await slowTask.promise;
  assert.equal(slowOutcome.ok, false);
  assert.equal(slowOutcome.code, "timeout");
  assert.equal(queue.stats().active, 0);

  // Cancel
  const cancelTask = queue.enqueue("c1", () => new Promise(() => {}));
  assert.equal(queue.cancel("c1"), true);
  const cancelOutcome = await cancelTask.promise;
  assert.equal(cancelOutcome.ok, false);
  assert.equal(cancelOutcome.code, "cancelled");
  assert.equal(queue.stats().active, 0);

  // Restart / reset
  const r1 = queue.enqueue("r1", () => new Promise(() => {}));
  const r2 = queue.enqueue("r2", () => "never");
  queue.reset();
  assert.equal((await r1.promise).code, "restarted");
  assert.equal((await r2.promise).code, "restarted");
  assert.equal(queue.stats().active, 0);
  assert.equal(queue.stats().pending, 0);

  // Queue works after reset
  const recovered = queue.enqueue("ok", () => 42);
  assert.deepEqual(await recovered.promise, { ok: true, id: "ok", value: 42 });
});
