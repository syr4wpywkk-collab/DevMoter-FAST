import test from "node:test";
import assert from "node:assert/strict";
import { baseAuditTarget, createAuthAudit } from "../server/auth-audit.mjs";

function fakeBase(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), headers: init.headers, ...body });
    const result = handler(body);
    return { ok: result.status ? result.status < 400 : true, status: result.status || 200, async json() { return result; } };
  };
  return { calls, fetchImpl };
}

test("Base target must be a loopback http origin", () => {
  assert.equal(baseAuditTarget(""), null);
  assert.equal(String(baseAuditTarget("http://127.0.0.1:8790", "app")), "http://127.0.0.1:8790/v1/databases/app/query");
  for (const bad of ["https://base.example", "http://10.0.0.2:8790", "http://127.0.0.1:8790/x", "http://u:p@127.0.0.1:8790"]) {
    assert.throws(() => baseAuditTarget(bad));
  }
  assert.throws(() => baseAuditTarget("http://127.0.0.1:8790", "../etc"));
});

test("sign-ins are written with only time, method, outcome and source, using the API key", async () => {
  const base = fakeBase(() => ({ results: [] }));
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", apiKey: "dmb-key", fetchImpl: base.fetchImpl, now: () => 1000 });
  await audit.record({ method: "local", outcome: "locked", local: true });
  await audit.record({ method: "github", outcome: "success", local: false });
  await audit.record({ method: "evil", outcome: "success", local: false });
  assert.match(base.calls[0].sql, /^CREATE TABLE IF NOT EXISTS devmoter_auth_events/);
  assert.deepEqual(base.calls.slice(1).map(call => call.params), [[1000, "local", "locked", "local"], [1000, "github", "success", "remote"]]);
  assert.equal(base.calls[1].headers.authorization, "Bearer dmb-key");
  assert.equal(base.calls.length, 3, "unknown methods are not recorded and the table is created once");
});

test("history returns recent events and 24-hour failure and lock counts", async () => {
  const base = fakeBase(({ sql }) => sql.startsWith("CREATE") ? { results: [] } : { results: [
    { rows: [{ at: 5, method: "local", outcome: "failure", source: "remote" }] },
    { rows: [{ failures: 3, locks: 1 }] }
  ] });
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: base.fetchImpl, now: () => 90_000_000 });
  assert.deepEqual(await audit.history(), { enabled: true, available: true,
    events: [{ at: 5, method: "local", outcome: "failure", source: "remote" }], last24h: { failures: 3, locks: 1 } });
  assert.deepEqual(base.calls.at(-1).params, [20, 90_000_000 - 24 * 60 * 60 * 1000]);
});

test("Base being down never throws and reports the history as unavailable", async () => {
  const errors = [];
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, onError: error => errors.push(error) });
  await audit.record({ method: "local", outcome: "success", local: true });
  assert.deepEqual(await audit.history(), { enabled: true, available: false });
  assert.equal(errors.length, 2);
  assert.deepEqual(await createAuthAudit().history(), { enabled: false });
});
