import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSignIn } from "../server/security-agent-sign-in.mjs";
import { ExternalAuth } from "../server/external-auth.mjs";

const TOKEN = "dsasvc_" + "f".repeat(64);

async function agent(t, handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const [status, reply] = handler(req, body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test("signs in with the service token, keeps the Agent token server-side, and re-checks it", async t => {
  let alive = true;
  const a = await agent(t, (req, body) => {
    if (req.url === "/v1/auth/login") {
      const b = JSON.parse(body);
      if (b.password !== "pw") return [401, { error: "invalid-credentials" }];
      if (!b.code) return [401, { error: "mfa-required" }];
      return [200, { token: "dsasess_x", session: { user: b.user, mfa: true } }];
    }
    if (req.url === "/v1/auth/session") return alive ? [200, { session: {} }] : [401, { error: "session-invalid" }];
    if (req.url === "/v1/auth/logout") return [200, { ok: true }];
    return [404, {}];
  });
  let clock = 0;
  const s = createAgentSignIn({ url: a.url, token: TOKEN, owner: "owner", recheckMs: 1000, now: () => clock });

  assert.deepEqual(await s.login({ user: "guest", password: "pw", code: "123456" }), { ok: false, status: 401, error: "invalid-credentials" });
  assert.equal(a.seen.length, 0, "other Agent users are refused before the Agent");
  assert.equal(createAgentSignIn({ url: a.url, token: TOKEN }).enabled, false, "off until the owner's account is named");
  assert.deepEqual(await s.login({ user: "owner", password: "bad" }), { ok: false, status: 401, error: "invalid-credentials" });
  assert.deepEqual(await s.login({ user: "owner", password: "pw" }), { ok: false, status: 401, error: "mfa-required" });
  const r = await s.login({ user: "owner", password: "pw", code: "123456" });
  assert.equal(r.ok, true);
  assert.equal(r.mfa, true);
  assert.match(r.device, /^fast-[0-9a-f]{24}$/);
  const login = a.seen.at(-1);
  assert.equal(login.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(JSON.parse(login.body), { user: "owner", password: "pw", device: r.device, code: "123456" });

  s.bind("fast-session-1", r);
  assert.equal(await s.verify("fast-session-1"), true);
  assert.equal(a.seen.length, 3, "cached within recheckMs");
  clock = 2000;
  assert.equal(await s.verify("fast-session-1"), true);
  const check = a.seen.at(-1);
  assert.equal(check.headers["x-devmoter-session"], "dsasess_x");
  assert.equal(check.headers["x-devmoter-device"], r.device);
  alive = false;
  clock = 4000;
  assert.equal(await s.verify("fast-session-1"), false, "revoked in HOME or the Agent");
  alive = true;
  clock = 6000;
  assert.equal(await s.verify("fast-session-1"), false, "stays ended");
  assert.equal(await s.verify("unknown"), false, "no binding (e.g. after a FAST restart)");
});

test("an unreachable or misconfigured Agent fails closed", async t => {
  const down = createAgentSignIn({ url: "http://127.0.0.1:9", token: TOKEN, owner: "o", timeoutMs: 500 });
  assert.deepEqual(await down.login({ user: "o", password: "p" }), { ok: false, status: 503, error: "security-agent-unavailable" });
  const remote = createAgentSignIn({ url: "http://example.com", token: TOKEN, owner: "o" });
  assert.equal((await remote.login({ user: "o", password: "p" })).status, 503, "loopback only");

  let up = true;
  const a = await agent(t, req => (req.url === "/v1/auth/session" ? (up ? [200, {}] : [503, { error: "x" }]) : [200, { token: "t", session: {} }]));
  let clock = 0;
  const s = createAgentSignIn({ url: a.url, token: TOKEN, owner: "o", recheckMs: 10, now: () => clock });
  s.bind("id", await s.login({ user: "o", password: "p" }));
  up = false;
  clock = 100;
  assert.equal(await s.verify("id"), false, "refused while the Agent is down");
  up = true;
  clock = 200;
  assert.equal(await s.verify("id"), true, "back once it answers again");
});

test("logout and logoutExcept end the Agent sessions", async t => {
  const a = await agent(t, req => (req.url === "/v1/auth/login" ? [200, { token: `t${Math.random()}`, session: {} }] : [200, {}]));
  const s = createAgentSignIn({ url: a.url, token: TOKEN, owner: "o" });
  for (const id of ["a", "b", "c"]) s.bind(id, await s.login({ user: "o", password: "p" }));
  await s.logoutExcept("a");
  assert.equal(a.seen.filter(r => r.url === "/v1/auth/logout").length, 2);
  await s.logout("a");
  assert.equal(await s.verify("a"), false);
  assert.equal(await s.verify("b"), false);
});

test("ExternalAuth accepts a devmoter session only while it verifies", async t => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-auth-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let ok = true;
  const auth = new ExternalAuth({ configDir: dir, verifySession: async () => ok });
  const req = { headers: { host: "devmoter.test" }, socket: {} };
  const result = await auth.createSession(req, { provider: "devmoter", subject: "owner", login: "owner", name: "owner" }, { assurance: "mfa" });
  const token = /devmoter_session=([^;]+)/.exec(result.cookie)[1];
  const withCookie = { headers: { host: "devmoter.test", cookie: `devmoter_session=${token}` }, socket: {} };
  assert.equal((await auth.session(withCookie))?.provider, "devmoter");
  ok = false;
  assert.equal(await auth.session(withCookie), null);
  const plain = new ExternalAuth({ configDir: dir });
  assert.equal(await plain.session(withCookie), null, "no verifier: refused");
});

test("ExternalAuth ends the Agent session when another sign-in replaces a devmoter session", async t => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-auth-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ended = [];
  const auth = new ExternalAuth({ configDir: dir, verifySession: async () => true, endSession: async s => ended.push(s.id) });
  const req = { headers: { host: "devmoter.test" }, socket: {} };
  const first = await auth.createSession(req, { provider: "devmoter", subject: "owner", login: "owner", name: "owner" }, { assurance: "mfa" });
  const token = /devmoter_session=([^;]+)/.exec(first.cookie)[1];
  const withCookie = { headers: { host: "devmoter.test", cookie: `devmoter_session=${token}` }, socket: {} };
  await auth.createSession(withCookie, { provider: "passkey", subject: "owner", login: "owner", name: "owner" }, { assurance: "mfa" });
  assert.deepEqual(ended, [first.session.id]);
  await auth.createSession(req, { provider: "passkey", subject: "owner", login: "owner", name: "owner" });
  assert.equal(ended.length, 1, "only devmoter sessions");
});
