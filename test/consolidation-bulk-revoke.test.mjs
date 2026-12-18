import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalAuth } from "../server/external-auth.mjs";

const req = cookie => ({ headers: { host: "fast.example.invalid", ...(cookie ? { cookie } : {}) }, socket: {} });
const bearer = result => result.cookie.split(";")[0];
async function fixture(t, options = {}) {
  const configDir = await mkdtemp(join(tmpdir(), "fast-bulk-revoke-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const ended = [], revoked = [], failures = [];
  const auth = new ExternalAuth({ configDir, verifySession: async () => true,
    onSessionRevoked: s => revoked.push(s.id),
    endSession: async s => { ended.push(s.id); return true; },
    onEndSessionFailure: id => failures.push(id), ...options });
  const create = (provider = "devmoter") => auth.createSession(req(), { provider, subject: "owner" }, { assurance: provider === "devmoter" ? "home-mfa" : "password" });
  return { auth, create, ended, revoked, failures };
}
test("bulk revoke preserves current session and ends other delegated parents exactly once", async t => {
  const f = await fixture(t);
  const current = await f.create(), other = await f.create(), local = await f.create("local");
  const ownerId = current.session.ownerId;
  const token = f.auth.token(req(bearer(current)));
  assert.equal(await f.auth.sessions.revokeOthers({ ownerId, currentToken: token }), 2);
  assert.ok(await f.auth.session(req(bearer(current))));
  assert.equal(await f.auth.session(req(bearer(other))), null);
  assert.equal(await f.auth.session(req(bearer(local))), null);
  assert.deepEqual(f.ended, [other.session.id]);
  assert.deepEqual(new Set(f.revoked), new Set([other.session.id, local.session.id]));
  assert.equal(await f.auth.sessions.revokeOthers({ ownerId, currentToken: token }), 0);
  assert.equal(f.ended.length, 1);
});
test("revoke by ID respects owner and provider revoke and owner revoke notify parents", async t => {
  const f = await fixture(t);
  const a = await f.create(), b = await f.create(), c = await f.create("local");
  const ownerId = a.session.ownerId;
  assert.equal(await f.auth.sessions.revokeById(a.session.id, { ownerId: "other" }), false);
  assert.equal(f.ended.length, 0);
  assert.equal(await f.auth.sessions.revokeById(a.session.id, { ownerId }), true);
  assert.equal(await f.auth.sessions.revokeProvider(ownerId, "devmoter"), 1);
  assert.equal(await f.auth.sessions.revokeOwner(ownerId), 1);
  assert.deepEqual(f.ended, [a.session.id, b.session.id]);
  assert.deepEqual(f.revoked, [a.session.id, b.session.id, c.session.id]);
});
test("expiry and capacity eviction notify parents without bearer disclosure", async t => {
  const f = await fixture(t, { sessionTtlMs: 60000 });
  let now = Date.now();
  f.auth.sessions.now = () => now;
  f.auth.sessions.maxSessions = 1;
  const a = await f.create(), b = await f.create();
  assert.deepEqual(f.ended, [a.session.id]);
  now += 60001;
  assert.equal(await f.auth.session(req(bearer(b))), null);
  assert.deepEqual(f.ended, [a.session.id, b.session.id]);
});
test("step-up changes bearer not session identity and does not trigger removal", async t => {
  const f = await fixture(t);
  const a = await f.create();
  const b = await f.auth.stepUpHomePasskey(req(bearer(a)), a.session.id);
  assert.equal(a.session.id, b.session.id);
  assert.deepEqual(f.ended, []);
  assert.deepEqual(f.revoked, []);
});
test("cleanup deadline aborts and reports without restoring removed sessions", async t => {
  let signal, localCancelled = false;
  const f = await fixture(t, { endSessionTimeoutMs: 10,
    onSessionRevoked: () => { localCancelled = true; },
    endSession: async (_s, ctx) => { assert.equal(localCancelled, true); signal = ctx.signal; return new Promise(() => {}); } });
  const a = await f.create();
  await f.auth.logout(req(bearer(a)));
  assert.ok(signal?.aborted);
  assert.deepEqual(f.failures, [a.session.id]);
  assert.equal(await f.auth.session(req(bearer(a))), null);
});
test("cleanup callbacks may read registry and see durable removal", async t => {
  let f;
  f = await fixture(t, { endSession: async s => {
    assert.equal((await f.auth.sessions.list({ ownerId: s.ownerId })).some(v => v.id === s.id), false);
    return true;
  } });
  const a = await f.create();
  await f.auth.sessions.revokeOwner(a.session.ownerId);
  assert.deepEqual(f.failures, []);
});
