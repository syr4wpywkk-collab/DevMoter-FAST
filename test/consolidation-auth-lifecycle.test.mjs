import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalAuth } from "../server/external-auth.mjs";

const req = (cookie, host = "fast.example.invalid") => ({ headers: { host, ...(cookie ? { cookie } : {}) }, socket: {} });
const bearer = result => result.cookie.split(";")[0];
async function fixture(t, options = {}) {
  const configDir = await mkdtemp(join(tmpdir(), "fast-auth-lifecycle-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  let allowed = true;
  const ended = [], failures = [];
  const auth = new ExternalAuth({ configDir, verifySession: async () => allowed,
    endSession: async s => { ended.push(s.id); return true; },
    onEndSessionFailure: id => failures.push(id), ...options });
  const created = await auth.createSession(req(), { provider: "devmoter", subject: "owner" }, { assurance: "home-mfa" });
  return { auth, created, request: req(bearer(created)), ended, failures, deny: () => { allowed = false; } };
}

test("HOME step-up rotates bearer, preserves session identity and expiry, and remains parent-bound", async t => {
  const f = await fixture(t);
  const next = await f.auth.stepUpHomePasskey(f.request, f.created.session.id);
  assert.equal(next.session.id, f.created.session.id);
  assert.equal(next.session.ownerId, f.created.session.ownerId);
  assert.equal(next.session.expiresAt, f.created.session.expiresAt);
  assert.equal(next.session.provider, "devmoter");
  assert.equal(next.session.assurance, "home-passkey");
  assert.notEqual(bearer(next), bearer(f.created));
  assert.equal(await f.auth.session(f.request), null);
  assert.ok(await f.auth.session(req(bearer(next))));
  assert.deepEqual(f.ended, []);
  f.deny();
  assert.equal(await f.auth.session(req(bearer(next))), null);
});

test("step-up rejects missing, mismatched, revoked and wrong-host sessions without independent fallback", async t => {
  const f = await fixture(t);
  for (const [request, id] of [[req(), f.created.session.id], [f.request, "wrong"], [req(bearer(f.created), "other.example.invalid"), f.created.session.id]]) {
    await assert.rejects(() => f.auth.stepUpHomePasskey(request, id), { status: 401 });
  }
  f.deny();
  await assert.rejects(() => f.auth.passkeyLogin(f.request), { status: 401 });
});

test("concurrent step-up can rotate the original bearer only once", async t => {
  const f = await fixture(t);
  const results = await Promise.allSettled([1, 2].map(() => f.auth.stepUpHomePasskey(f.request, f.created.session.id)));
  assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(results.filter(x => x.status === "rejected" && x.reason.status === 401).length, 1);
  assert.equal(await f.auth.session(f.request), null);
});

test("parent refusal after bearer rotation removes the rotated session", async t => {
  let checks = 0;
  const f = await fixture(t, { verifySession: async () => ++checks === 1 });
  await assert.rejects(() => f.auth.stepUpHomePasskey(f.request, f.created.session.id), { status: 401 });
  assert.equal((await f.auth.sessions.list({ ownerId: f.created.session.ownerId })).length, 0);
  assert.deepEqual(f.ended, [f.created.session.id]);
});

test("logout revokes locally before ending the parent, and repeated logout is harmless", async t => {
  let f;
  f = await fixture(t, { endSession: async s => {
    assert.equal(await f.auth.session(f.request), null);
    f.ended.push(s.id);
    return true;
  } });
  assert.match(await f.auth.logout(f.request), /Max-Age=0/);
  await f.auth.logout(f.request);
  assert.deepEqual(f.ended, [f.created.session.id]);
});

test("parent cleanup failure cannot restore local session and is reported", async t => {
  const f = await fixture(t, { endSession: async () => { throw new Error("unavailable"); } });
  assert.match(await f.auth.logout(f.request), /Max-Age=0/);
  assert.equal(await f.auth.session(f.request), null);
  assert.deepEqual(f.failures, [f.created.session.id]);
});

test("replacement removes previous delegated bearer and requests upstream cleanup", async t => {
  const f = await fixture(t);
  const expected = { username: "owner", password: "fixture-password" };
  const next = await f.auth.localLogin(f.request, expected, expected);
  assert.equal(await f.auth.session(f.request), null);
  assert.equal((await f.auth.session(req(bearer(next)))).provider, "local");
  assert.deepEqual(f.ended, [f.created.session.id]);
});

test("wrong-host logout cannot revoke a valid bearer on another host", async t => {
  const f = await fixture(t);
  await f.auth.logout(req(bearer(f.created), "other.example.invalid"));
  assert.ok(await f.auth.session(f.request));
  assert.deepEqual(f.ended, []);
});
