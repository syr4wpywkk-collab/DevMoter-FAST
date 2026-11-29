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
  const base = fakeBase(({ sql }) => sql.startsWith("CREATE") ? { results: [] }
    : sql.includes("ORDER BY") ? { results: [{ rows: [{ at: 5, method: "local", outcome: "failure", source: "remote" }] }] }
    : { results: [{ rows: [{ failures: 3, locks: 1 }] }] });
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: base.fetchImpl, now: () => 90_000_000 });
  assert.deepEqual(await audit.history(), { enabled: true, available: true,
    events: [{ at: 5, method: "local", outcome: "failure", source: "remote" }], last24h: { failures: 3, locks: 1 } });
  assert.deepEqual(base.calls.at(-1).params, [90_000_000 - 24 * 60 * 60 * 1000]);
});

test("an empty history shows no events even though the counts row exists", async () => {
  const base = fakeBase(({ sql }) => sql.includes("ORDER BY") || sql.startsWith("CREATE") ? { results: [] } : { results: [{ rows: [{ failures: 0, locks: 0 }] }] });
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: base.fetchImpl });
  assert.deepEqual(await audit.history(), { enabled: true, available: true, events: [], last24h: { failures: 0, locks: 0 } });
});

test("failure writes are capped per minute so unauthenticated callers cannot flood the history", async () => {
  const base = fakeBase(() => ({ results: [] }));
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: base.fetchImpl, now: () => 0 });
  for (let i = 0; i < 25; i += 1) await audit.record({ method: "passkey", outcome: "failure", local: false });
  await audit.record({ method: "local", outcome: "locked", local: true });
  await audit.record({ method: "github", outcome: "success", local: false });
  const inserts = base.calls.filter(call => call.sql.startsWith("INSERT"));
  assert.equal(inserts.filter(call => call.params[2] === "failure").length, 20);
  assert.deepEqual(inserts.slice(-2).map(call => call.params[2]), ["locked", "success"], "PC lockouts and successes are never dropped");
});

test("a mistyped Base URL disables history instead of stopping the server", async () => {
  const errors = [];
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790/v1/databases/app/query", onError: error => errors.push(error) });
  assert.equal(errors.length, 1);
  await audit.record({ method: "local", outcome: "success", local: true });
  assert.deepEqual(await audit.history(), { enabled: true, available: false });
});

test("Base being down never throws and reports the history as unavailable", async () => {
  const errors = [];
  const audit = createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: async () => { throw new Error("ECONNREFUSED"); }, onError: error => errors.push(error) });
  await audit.record({ method: "local", outcome: "success", local: true });
  assert.deepEqual(await audit.history(), { enabled: true, available: false });
  assert.equal(errors.length, 2);
  assert.deepEqual(await createAuthAudit().history(), { enabled: false });
});

test("this PC's lockouts stay in the list even when remote failures fill the recent rows", async () => {
  const remote = Array.from({ length: 20 }, (_, i) => ({ id: 100 - i, at: 100 - i, method: "passkey", outcome: "failure", source: "remote" }));
  const base = fakeBase(({ sql }) => sql.startsWith("CREATE") ? { results: [] }
    : sql.includes("source = 'local'") ? { results: [{ rows: [{ id: 3, at: 3, method: "local", outcome: "locked", source: "local" }] }] }
    : sql.includes("ORDER BY") ? { results: [{ rows: remote }] }
    : { results: [{ rows: [{ failures: 20, locks: 1 }] }] });
  const history = await createAuthAudit({ url: "http://127.0.0.1:8790", fetchImpl: base.fetchImpl }).history();
  assert.equal(history.events.length, 21);
  assert.deepEqual(history.events.at(-1), { at: 3, method: "local", outcome: "locked", source: "local" });
});
