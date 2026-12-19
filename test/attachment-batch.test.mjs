import test from "node:test";
import assert from "node:assert/strict";
import {
  createAttachmentBatchItem,
  getSendableAttachments,
  markAttachmentCancelled,
  runAttachmentBatch,
  runAttachmentItem,
  summarizeAttachmentBatch
} from "../src/attachment-batch.mjs";

function makeFile(name, type = "text/plain", size = 10) {
  return { name, type, size };
}

test("batch upload continues after failure and preserves succeeded items", async () => {
  const items = [
    createAttachmentBatchItem({ id: "1", file: makeFile("a.txt"), kind: "file" }),
    createAttachmentBatchItem({ id: "2", file: makeFile("b.txt"), kind: "file" }),
    createAttachmentBatchItem({ id: "3", file: makeFile("c.txt"), kind: "file" })
  ];
  const seenStatuses = [];

  const summary = await runAttachmentBatch(
    items,
    async item => {
      if (item.id === "2") throw new Error("network down");
      return { uploadId: `up-${item.id}` };
    },
    {
      onUpdate: item => seenStatuses.push(`${item.id}:${item.status}`)
    }
  );

  assert.deepEqual(summary, {
    total: 3,
    pending: 0,
    uploading: 0,
    succeeded: 2,
    failed: 1,
    cancelled: 0,
    hasPartialFailure: true
  });
  assert.equal(items[0].status, "succeeded");
  assert.equal(items[0].uploadId, "up-1");
  assert.equal(items[1].status, "failed");
  assert.equal(items[1].error, "network down");
  assert.equal(items[1].attempts, 1);
  assert.equal(items[2].status, "succeeded");
  assert.equal(items[2].uploadId, "up-3");

  const sendable = getSendableAttachments(items);
  assert.deepEqual(sendable.map(i => i.id), ["1", "3"]);
  assert.ok(seenStatuses.includes("2:uploading"));
  assert.ok(seenStatuses.includes("2:failed"));
});

test("cancelled item is tracked individually without blocking remaining uploads", async () => {
  const items = [
    createAttachmentBatchItem({ id: "1", file: makeFile("first.png", "image/png"), kind: "image" }),
    createAttachmentBatchItem({ id: "2", file: makeFile("second.png", "image/png"), kind: "image" })
  ];
  const controller = new AbortController();
  controller.abort();

  const summary = await runAttachmentBatch(
    items,
    async item => ({ uploadId: `up-${item.id}` }),
    {
      getSignal: item => (item.id === "1" ? controller.signal : undefined)
    }
  );

  assert.equal(items[0].status, "cancelled");
  assert.equal(items[1].status, "succeeded");
  assert.equal(summary.cancelled, 1);
  assert.equal(summary.succeeded, 1);
  assert.equal(summary.hasPartialFailure, true);
});

test("retrying a failed item increments attempts and transitions to succeeded", async () => {
  const item = createAttachmentBatchItem({ id: "r1", file: makeFile("retry.txt"), kind: "file" });
  let failOnce = true;

  await runAttachmentItem(item, async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("temporary 503");
    }
    return { uploadId: "up-r1" };
  });
  assert.equal(item.status, "failed");
  assert.equal(item.attempts, 1);

  await runAttachmentItem(item, async () => ({ uploadId: "up-r1" }));
  assert.equal(item.status, "succeeded");
  assert.equal(item.attempts, 2);
  assert.equal(item.error, undefined);
  assert.equal(item.uploadId, "up-r1");
});

test("legacy attachments without status remain sendable when uploadId is set", () => {
  const legacy = { id: "leg", name: "old.txt", type: "text/plain", kind: "file", size: 5, uploadId: "u-old" };
  const cancelled = markAttachmentCancelled(
    createAttachmentBatchItem({ id: "c", file: makeFile("c.txt"), kind: "file" })
  );
  assert.deepEqual(getSendableAttachments([legacy, cancelled]).map(i => i.id), ["leg"]);
  assert.equal(summarizeAttachmentBatch([legacy, cancelled]).succeeded, 1);
});
