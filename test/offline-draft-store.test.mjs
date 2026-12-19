import test from "node:test";
import assert from "node:assert/strict";
import {
  OFFLINE_DRAFT_SCHEMA_VERSION,
  assertSessionActive,
  buildDraftScopeKey,
  containsSensitiveDraftContent,
  createMemoryBacking,
  createOfflineDraftStore,
  getStorageScopeDescription
} from "../src/offline-draft-store.mjs";

const scopeA = { ownerId: "owner-1", deviceId: "dev-1", projectId: "proj-a" };
const scopeB = { ownerId: "owner-2", deviceId: "dev-1", projectId: "proj-a" };

test("isolates drafts by owner, device, and project", () => {
  const store = createOfflineDraftStore();
  assert.equal(store.saveDraft(scopeA, "draft for owner 1").stored, true);
  assert.equal(store.restoreDraft(scopeB, { explicit: true }), null);
  assert.equal(store.restoreDraft({ ...scopeA, deviceId: "dev-2" }, { explicit: true }), null);
  assert.equal(store.restoreDraft({ ...scopeA, projectId: "proj-b" }, { explicit: true }), null);
  assert.equal(store.restoreDraft(scopeA, { explicit: true })?.text, "draft for owner 1");
});

test("requires explicit user selection to restore a draft (no auto-mutation)", () => {
  const store = createOfflineDraftStore();
  store.saveDraft(scopeA, "pending draft");
  assert.throws(() => store.restoreDraft(scopeA), (err) => err.code === "EXPLICIT_RESTORE_REQUIRED");
  assert.equal(store.restoreDraft(scopeA, { explicit: true })?.kind, "draft");
});

test("blocks sensitive content such as bearer tokens, api keys, and private keys", () => {
  const store = createOfflineDraftStore();
  const samples = [
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "const key = 'sk-1234567890abcdefghijklmnop'",
    "password=supersecretpassword",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIE"
  ];
  for (const text of samples) {
    assert.equal(containsSensitiveDraftContent(text), true);
    const result = store.saveDraft(scopeA, text);
    assert.equal(result.stored, false);
    assert.equal(result.reason, "sensitive_content_blocked");
  }
  assert.equal(store.getStats().entryCount, 0);
});

test("respects persistenceEnabled opt-out and provides storage scope description", () => {
  const store = createOfflineDraftStore({ persistenceEnabled: false });
  const result = store.saveDraft(scopeA, "hello world");
  assert.equal(result.stored, false);
  assert.equal(result.reason, "persistence_disabled");
  assert.match(getStorageScopeDescription(), /owner\/device\/project/i);
});

test("expires drafts after TTL", () => {
  let clock = 1_000;
  const store = createOfflineDraftStore({ ttlMs: 500, now: () => clock });
  store.saveDraft(scopeA, "ephemeral");
  clock = 1_600;
  assert.equal(store.restoreDraft(scopeA, { explicit: true }), null);
  assert.equal(store.getStats().entryCount, 0);
});

test("evicts least-recently-used entries on size and entry limits and rejects oversized drafts", () => {
  let clock = 100;
  const store = createOfflineDraftStore({ maxEntries: 2, maxBytes: 40, now: () => clock++ });
  const s1 = { ...scopeA, projectId: "p1" };
  const s2 = { ...scopeA, projectId: "p2" };
  const s3 = { ...scopeA, projectId: "p3" };
  store.saveDraft(s1, "1234567890");
  store.saveDraft(s2, "1234567890");
  // Touch s1 so s2 becomes LRU.
  store.restoreDraft(s1, { explicit: true });
  store.saveDraft(s3, "1234567890");
  assert.equal(store.restoreDraft(s1, { explicit: true })?.text, "1234567890");
  assert.equal(store.restoreDraft(s2, { explicit: true }), null);
  assert.equal(store.restoreDraft(s3, { explicit: true })?.text, "1234567890");
  assert.throws(() => store.saveDraft(s1, "x".repeat(50)), (err) => err.code === "DRAFT_QUOTA_EXCEEDED");
});

test("migrates v0 records and safely drops corrupted records", () => {
  const backing = createMemoryBacking();
  const key = buildDraftScopeKey(scopeA);
  backing.set(key, { schemaVersion: 0, ...scopeA, text: "legacy draft" });
  const store = createOfflineDraftStore({ backing });
  const restored = store.restoreDraft(scopeA, { explicit: true });
  assert.equal(restored?.text, "legacy draft");
  assert.equal(restored?.schemaVersion, OFFLINE_DRAFT_SCHEMA_VERSION);

  backing.set(key, { schemaVersion: 99, corrupted: true });
  assert.equal(store.restoreDraft(scopeA, { explicit: true }), null);
  assert.equal(backing.get(key), undefined);
});

test("detects multi-tab revision conflicts", () => {
  const store = createOfflineDraftStore();
  const first = store.saveDraft(scopeA, "tab 1", { expectedRevision: 0 });
  assert.equal(first.revision, 1);
  assert.throws(
    () => store.saveDraft(scopeA, "tab 2 stale", { expectedRevision: 0 }),
    (err) => err.code === "DRAFT_CONFLICT" && err.currentRevision === 1
  );
  const next = store.saveDraft(scopeA, "tab 2 merged", { expectedRevision: 1 });
  assert.equal(next.revision, 2);
});

test("clears drafts on owner change, logout, and unpair; rejects revoked sessions", () => {
  const store = createOfflineDraftStore();
  store.saveDraft(scopeA, "owner 1 draft");
  store.saveDraft(scopeB, "owner 2 draft");
  assert.equal(store.clearOwner("owner-1"), 1);
  assert.equal(store.restoreDraft(scopeA, { explicit: true }), null);
  assert.equal(store.restoreDraft(scopeB, { explicit: true })?.text, "owner 2 draft");
  store.clearAll();
  assert.equal(store.getStats().entryCount, 0);

  assert.throws(() => assertSessionActive({ revoked: true }), (err) => err.code === "SESSION_REVOKED");
  assert.throws(() => assertSessionActive({ loggedOut: true }), (err) => err.code === "SESSION_REVOKED");
  assert.throws(() => assertSessionActive({ expired: true }), (err) => err.code === "SESSION_REVOKED");
  assert.doesNotThrow(() => assertSessionActive({ revoked: false, loggedOut: false, expired: false }));
});
