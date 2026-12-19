import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readStreamWithIdleTimeout, writeWithBackpressure } from "../server/sse-upstream.mjs";

function createFakeResponse({ backpressureOnce = false } = {}) {
  const res = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  res.chunks = [];
  let shouldPause = backpressureOnce;
  res.write = chunk => {
    res.chunks.push(chunk);
    if (shouldPause) {
      shouldPause = false;
      return false;
    }
    return true;
  };
  return res;
}

test("writeWithBackpressure returns true immediately when writable accepts chunk", async () => {
  const res = createFakeResponse();
  const ok = await writeWithBackpressure(res, Buffer.from("hello"));
  assert.equal(ok, true);
  assert.equal(res.chunks.length, 1);
  assert.equal(res.listenerCount("drain"), 0);
  assert.equal(res.listenerCount("close"), 0);
});

test("writeWithBackpressure pauses upstream read until drain", async () => {
  const res = createFakeResponse({ backpressureOnce: true });
  let pulled = 0;
  let cancelled = false;

  const body = new ReadableStream({
    pull(controller) {
      pulled += 1;
      if (pulled <= 3) {
        controller.enqueue(new TextEncoder().encode(`chunk-${pulled}`));
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    }
  });

  const streamPromise = readStreamWithIdleTimeout(body, {
    idleTimeoutMs: 5000,
    shouldStop: () => res.writableEnded || res.destroyed,
    onChunk: async value => {
      await writeWithBackpressure(res, Buffer.from(value));
    }
  });

  // Give the first pull a microtask to hit backpressure.
  await new Promise(resolve => setTimeout(resolve, 20));
  const pulledWhilePaused = pulled;
  assert.equal(res.chunks.length, 1);
  assert.equal(res.listenerCount("drain"), 1);

  // Resume downstream.
  res.emit("drain");
  const result = await streamPromise;

  assert.equal(result.done, true);
  assert.equal(cancelled, false);
  assert.equal(res.chunks.length, 3);
  assert.ok(pulledWhilePaused <= 2, `expected upstream pull to pause during backpressure, got ${pulledWhilePaused}`);
  assert.equal(res.listenerCount("drain"), 0);
});

test("writeWithBackpressure resolves false and releases listeners on close", async () => {
  const res = createFakeResponse({ backpressureOnce: true });
  const promise = writeWithBackpressure(res, Buffer.from("data"));
  assert.equal(res.listenerCount("drain"), 1);
  res.destroyed = true;
  res.emit("close");
  const ok = await promise;
  assert.equal(ok, false);
  assert.equal(res.listenerCount("drain"), 0);
  assert.equal(res.listenerCount("close"), 0);
  assert.equal(res.listenerCount("error"), 0);
});

test("writeWithBackpressure resolves false and releases listeners on abort", async () => {
  const res = createFakeResponse({ backpressureOnce: true });
  const ac = new AbortController();
  const promise = writeWithBackpressure(res, Buffer.from("data"), ac.signal);
  assert.equal(res.listenerCount("drain"), 1);
  ac.abort();
  const ok = await promise;
  assert.equal(ok, false);
  assert.equal(res.listenerCount("drain"), 0);
  assert.equal(res.listenerCount("close"), 0);
  assert.equal(res.listenerCount("error"), 0);
});
