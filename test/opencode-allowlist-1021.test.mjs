import assert from "node:assert/strict";
import test from "node:test";
import { classifyProxyRoute, PROXY_ROUTE_TABLE } from "../server/proxy-route-policy.mjs";

test("issue #1021: PROXY_ROUTE_TABLE defines explicit read and write allowlist", () => {
  assert.ok(PROXY_ROUTE_TABLE.length > 0);
  for (const entry of PROXY_ROUTE_TABLE) {
    assert.ok(["GET", "POST"].includes(entry.method), `unexpected method: ${entry.method}`);
    assert.ok(["read", "write"].includes(entry.kind), `unexpected kind: ${entry.kind}`);
    assert.ok(entry.template.startsWith("/api/"), `unexpected template: ${entry.template}`);
  }
});

test("issue #1021: allowlisted OpenCode routes and methods are accepted", () => {
  assert.deepEqual(classifyProxyRoute("GET", "/api/"), { method: "GET", template: "/api/", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/session"), { method: "GET", template: "/api/session", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/session/ses_abc"), { method: "GET", template: "/api/session/{id}", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/agent"), { method: "GET", template: "/api/agent", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/command"), { method: "GET", template: "/api/command", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/skill"), { method: "GET", template: "/api/skill", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/location"), { method: "GET", template: "/api/location", kind: "read" });
  assert.deepEqual(classifyProxyRoute("GET", "/api/pocket/providers"), { method: "GET", template: "/api/pocket/providers", kind: "read" });
  assert.deepEqual(classifyProxyRoute("POST", "/api/session"), { method: "POST", template: "/api/session", kind: "write" });
  assert.deepEqual(classifyProxyRoute("POST", "/api/session/ses_abc/agent"), { method: "POST", template: "/api/session/{id}/agent", kind: "write" });
  assert.deepEqual(classifyProxyRoute("POST", "/api/session/ses_abc/model"), { method: "POST", template: "/api/session/{id}/model", kind: "write" });
  assert.deepEqual(classifyProxyRoute("POST", "/api/session/ses_abc/shell"), { method: "POST", template: "/api/session/{id}/shell", kind: "write" });
  assert.deepEqual(classifyProxyRoute("POST", "/api/session/ses_abc/command"), { method: "POST", template: "/api/session/{id}/command", kind: "write" });
});

test("issue #1021: unallowlisted routes, wrong methods, and adapter-owned routes are rejected", () => {
  assert.equal(classifyProxyRoute("GET", "/api/experimental/unknown"), null);
  assert.equal(classifyProxyRoute("GET", "/api/pocket/runtime"), null);
  assert.equal(classifyProxyRoute("DELETE", "/api/session/ses_abc"), null);
  assert.equal(classifyProxyRoute("PUT", "/api/session/ses_abc/agent"), null);
  assert.equal(classifyProxyRoute("PATCH", "/api/session/ses_abc/model"), null);
  assert.equal(classifyProxyRoute("GET", "/api/session/ses_abc/shell"), null);
  assert.equal(classifyProxyRoute("POST", "/api/agent"), null);
  assert.equal(classifyProxyRoute("GET", "/api/session/ses_abc/extra/path"), null);
  assert.equal(classifyProxyRoute("POST", "/api/session/ses_abc/prompt"), null);
  assert.equal(classifyProxyRoute("GET", "/api/session/ses_abc/message"), null);
});
