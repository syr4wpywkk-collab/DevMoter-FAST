import test from "node:test";
import assert from "node:assert/strict";
import { createMobileLogin, createMobileLoginHandler, configuredMobileOrigin } from "../server/mobile-login.mjs";
import { localMobileTarget } from "../cli/mobile-login.mjs";
const origin = "https://devmoter.example.test";
const tokenFrom = value => new URL(value.pairingUrl).hash.split("=")[1];

test("host approval required; QR and redemption are independently single-use", () => {
  const flow = createMobileLogin({ origin });
  const issued = flow.issue(), token = tokenFrom(issued);
  assert.equal(flow.status(issued.pairingId).state, "issued");
  const phone = flow.begin(token);
  assert.notEqual(phone.claim, token);
  assert.throws(() => flow.begin(token));
  assert.throws(() => flow.redeem(token));
  assert.equal(flow.redeem(phone.claim), false);
  flow.approve(issued.pairingId, phone.code);
  assert.equal(flow.redeem(phone.claim), true);
  assert.throws(() => flow.redeem(phone.claim));
});
test("wrong approval cancels, expiry cancels even after approval, and old six-digit codes fail", () => {
  let now = 1000;
  const flow = createMobileLogin({ origin, now: () => now });
  const first = flow.issue(), p = flow.begin(tokenFrom(first));
  const wrong = p.code === "100000" ? "100001" : "100000";
  assert.throws(() => flow.approve(first.pairingId, wrong));
  assert.throws(() => flow.redeem(p.claim));
  const second = flow.issue(), q = flow.begin(tokenFrom(second));
  flow.approve(second.pairingId, q.code);
  now += 300000;
  assert.throws(() => flow.redeem(q.claim));
  assert.throws(() => flow.begin("123456"));
  assert.equal(configuredMobileOrigin("http://localhost"), null);
});
test("bounded registry and local-only CLI destination", () => {
  const flow = createMobileLogin({ origin });
  for (let i = 0; i < 8; i++) flow.issue();
  assert.throws(() => flow.issue(), /Too many/);
  assert.equal(localMobileTarget("http://127.0.0.1:8788", origin).origin, origin);
  for (const base of [origin, "http://remote.test", "http://127.0.0.1:8788/path", "http://user@localhost:8788"]) assert.throws(() => localMobileTarget(base, origin));
});
test("HTTP boundary blocks remote issue, cross-origin begin, passkey policy, and redemption before approval", async () => {
  let issued = 0;
  const opts = { origin, enabled: true, localRequest: req => req.local === true, clientIp: () => "fixture",
    readJson: async req => req.data,
    json: (res, status, body) => Object.assign(res, { status, body }),
    jsonWithCookie: (res, status, body, cookies) => Object.assign(res, { status, body, cookies }),
    issueSession: async () => { issued++; return ["owner=fixture", "device=fixture"]; } };
  const handle = createMobileLoginHandler(opts);
  async function call(action, data = {}, { local = false, auth = false, suppliedOrigin = origin, host = "devmoter.example.test", handler = handle } = {}) {
    const res = {};
    await handler({ method: "POST", data, local, basicAuthStatus: auth ? "ok" : "missing", headers: { origin: suppliedOrigin, host, "content-type": "application/json", "x-devmoter-cli": "mobile-login" } }, res, new URL(origin + "/api/mobile-login/" + action));
    return res;
  }
  const host = { local: true, auth: true, host: "localhost:8788" };
  assert.equal((await call("issue", {}, { auth: true })).status, 403);
  assert.equal((await call("issue", {}, { ...host, handler: createMobileLoginHandler({ ...opts, enabled: false }) })).status, 403);
  const qr = (await call("issue", {}, host)).body;
  assert.equal((await call("begin", { token: tokenFrom(qr) }, { suppliedOrigin: "https://other.test" })).status, 403);
  assert.equal((await call("begin", { token: tokenFrom(qr) }, { host: "other.test" })).status, 403);
  const phone = (await call("begin", { token: tokenFrom(qr) })).body;
  assert.equal((await call("redeem", { claim: phone.claim })).status, 202);
  assert.equal(issued, 0);
  assert.equal((await call("approve", { id: qr.pairingId, code: phone.code }, { auth: true })).status, 403);
  assert.equal((await call("approve", { id: qr.pairingId, code: phone.code }, host)).status, 200);
  const responses = await Promise.all([call("redeem", { claim: phone.claim }), call("redeem", { claim: phone.claim })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  assert.equal(issued, 1);
});
