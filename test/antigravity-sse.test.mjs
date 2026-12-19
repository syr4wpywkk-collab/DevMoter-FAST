import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createAntigravitySseBroker } from "../server/antigravity-sse.mjs";

function createMockResponse() {
  const res = new EventEmitter();
  res.chunks = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.write = (chunk) => {
    if (res.writableEnded || res.destroyed) return false;
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = () => {
    res.writableEnded = true;
    res.emit("close");
  };
  return res;
}

function createMockRequest(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  return req;
}

test("isolates events and snapshots by ownerId and sessionId", () => {
  const broker = createAntigravitySseBroker();
  const aliceS1 = createMockResponse();
  const aliceS2 = createMockResponse();
  const bobS1 = createMockResponse();

  broker.subscribe({ ownerId: "alice", sessionId: "s1", req: createMockRequest(), res: aliceS1 });
  broker.subscribe({ ownerId: "alice", sessionId: "s2", req: createMockRequest(), res: aliceS2 });
  broker.subscribe({ ownerId: "bob", sessionId: "s1", req: createMockRequest(), res: bobS1 });

  const result = broker.publish({
    ownerId: "alice",
    sessionId: "s1",
    event: "delta",
    data: { text: "secret-alice" },
    snapshot: { text: "secret-alice" }
  });

  assert.equal(result.delivered, 1);
  assert.equal(aliceS1.chunks.length, 1);
  assert.match(aliceS1.chunks[0], /secret-alice/);
  assert.equal(aliceS2.chunks.length, 0);
  assert.equal(bobS1.chunks.length, 0);

  assert.deepEqual(broker.getSnapshot({ ownerId: "alice", sessionId: "s1" })?.snapshot, { text: "secret-alice" });
  assert.equal(broker.getSnapshot({ ownerId: "alice", sessionId: "s2" }), null);
  assert.equal(broker.getSnapshot({ ownerId: "bob", sessionId: "s1" }), null);
});

test("revokeOwner and revokeSession disconnect streams immediately", () => {
  const broker = createAntigravitySseBroker();
  const aliceS1 = createMockResponse();
  const aliceS2 = createMockResponse();
  const bobS1 = createMockResponse();

  broker.subscribe({ ownerId: "alice", sessionId: "s1", req: createMockRequest(), res: aliceS1 });
  broker.subscribe({ ownerId: "alice", sessionId: "s2", req: createMockRequest(), res: aliceS2 });
  broker.subscribe({ ownerId: "bob", sessionId: "s1", req: createMockRequest(), res: bobS1 });

  assert.equal(broker.revokeSession("alice", "s1"), 1);
  assert.equal(aliceS1.writableEnded, true);
  assert.match(aliceS1.chunks.join(""), /event: auth_revoked/);
  assert.equal(aliceS2.writableEnded, false);
  assert.equal(bobS1.writableEnded, false);

  assert.equal(broker.revokeOwner("alice"), 1);
  assert.equal(aliceS2.writableEnded, true);
  assert.equal(bobS1.writableEnded, false);

  const pub = broker.publish({ ownerId: "alice", sessionId: "s2", event: "delta", data: { text: "after" } });
  assert.equal(pub.delivered, 0);
  assert.equal(broker.subscriberCount(), 1);
});

test("isAuthorized returning false disconnects subscriber before delivering event", () => {
  const broker = createAntigravitySseBroker();
  const res = createMockResponse();
  let authorized = true;

  broker.subscribe({
    ownerId: "alice",
    sessionId: "s1",
    req: createMockRequest(),
    res,
    isAuthorized: () => authorized
  });

  broker.publish({ ownerId: "alice", sessionId: "s1", event: "delta", data: { n: 1 } });
  assert.equal(res.chunks.length, 1);

  authorized = false;
  const pub = broker.publish({ ownerId: "alice", sessionId: "s1", event: "delta", data: { n: 2 } });
  assert.equal(pub.delivered, 0);
  assert.equal(res.writableEnded, true);
  assert.match(res.chunks.join(""), /auth_revoked/);
  assert.doesNotMatch(res.chunks.join(""), /"n":2/);
});

test("replays missed events on reconnect via Last-Event-ID and sends resync when expired", () => {
  const broker = createAntigravitySseBroker({ replayLimit: 2 });

  broker.publish({ ownerId: "alice", sessionId: "s1", event: "delta", data: { n: 1 }, snapshot: { n: 1 } });
  broker.publish({ ownerId: "alice", sessionId: "s1", event: "delta", data: { n: 2 }, snapshot: { n: 2 } });
  broker.publish({ ownerId: "alice", sessionId: "s1", event: "delta", data: { n: 3 }, snapshot: { n: 3 } });
  broker.publish({ ownerId: "bob", sessionId: "s1", event: "delta", data: { n: 99 }, snapshot: { n: 99 } });

  // Recent lastEventId (2) replays only event 3 for alice/s1.
  const replayRes = createMockResponse();
  broker.subscribe({
    ownerId: "alice",
    sessionId: "s1",
    req: createMockRequest({ "last-event-id": "2" }),
    res: replayRes
  });
  assert.equal(replayRes.chunks.length, 1);
  assert.match(replayRes.chunks[0], /id: 3/);
  assert.match(replayRes.chunks[0], /"n":3/);
  assert.doesNotMatch(replayRes.chunks[0], /99/);

  // Expired lastEventId (0) triggers resync with alice's snapshot only.
  const resyncRes = createMockResponse();
  broker.subscribe({
    ownerId: "alice",
    sessionId: "s1",
    req: createMockRequest({ "last-event-id": "0" }),
    res: resyncRes
  });
  assert.equal(resyncRes.chunks.length, 1);
  assert.match(resyncRes.chunks[0], /event: resync/);
  assert.match(resyncRes.chunks[0], /"snapshot":\{"n":3\}/);
});
