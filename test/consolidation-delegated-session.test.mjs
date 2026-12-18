import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExternalAuth } from "../server/external-auth.mjs";

const req = cookie => ({ headers: { host: "fast.example.invalid", ...(cookie ? { cookie } : {}) }, socket: {} });
async function fixture(t, options = {}) {
  const configDir = await mkdtemp(join(tmpdir(), "fast-delegated-session-"));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const auth = new ExternalAuth({ configDir, ...options });
  const created = await auth.createSession(req(), { provider: "devmoter", subject: "owner" }, { assurance: "home-mfa" });
  const request = req(created.cookie.split(";")[0]);
  const lookup = instance => instance.sessionById(created.session.ownerId, created.session.id, created.session.host);
  return { auth, request, lookup, configDir, created };
}
test("delegated session is denied by default via cookie and ID", async t => {
  const f = await fixture(t);
  assert.equal(await f.auth.session(f.request), null);
  assert.equal(await f.lookup(f.auth), null);
});
test("delegated lookups require fresh explicit true and revoke immediately", async t => {
  let verdict = true, checks = 0;
  const f = await fixture(t, { verifySession: async () => { checks++; return verdict; } });
  assert.equal((await f.auth.session(f.request)).id, f.created.session.id);
  assert.equal((await f.lookup(f.auth)).id, f.created.session.id);
  verdict = false;
  assert.equal(await f.auth.session(f.request), null);
  assert.equal(await f.lookup(f.auth), null);
  assert.equal(checks, 4);
});
test("malformed or failing delegated verifier is rejected", async t => {
  let verdict;
  const f = await fixture(t, { verifySession: async () => { if (verdict instanceof Error) throw verdict; return verdict; } });
  for (const value of [{ allowed: true }, "true", 1, undefined, new Error("unavailable")]) {
    verdict = value;
    assert.equal(await f.auth.session(f.request), null);
    assert.equal(await f.lookup(f.auth), null);
  }
});
test("persisted delegated session cannot authenticate after restart without authority", async t => {
  const f = await fixture(t, { verifySession: async () => true });
  assert.ok(await f.auth.session(f.request));
  const restarted = new ExternalAuth({ configDir: f.configDir });
  assert.equal(await restarted.session(f.request), null);
  assert.equal(await f.lookup(restarted), null);
});
test("local recovery does not depend on delegated verifier", async t => {
  const f = await fixture(t, { verifySession: async () => { throw new Error("not available"); } });
  const expected = { username: "owner", password: "fixture-password" };
  const local = await f.auth.localLogin(req(), expected, expected);
  assert.equal((await f.auth.session(req(local.cookie.split(";")[0]))).provider, "local");
  assert.equal((await f.auth.sessionById(local.session.ownerId, local.session.id, local.session.host)).provider, "local");
});
