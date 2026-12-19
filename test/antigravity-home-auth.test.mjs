import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { accessLevel, checkWorkspaceAccess } from "../server/access-policy.mjs";

const SERVER_MJS = readFileSync(resolve("server.mjs"), "utf8");

const ANTIGRAVITY_ROUTES = [
  { method: "GET", path: "/api/antigravity/health" },
  { method: "GET", path: "/api/antigravity/models" },
  { method: "GET", path: "/api/antigravity/conversations" },
  { method: "GET", path: "/api/antigravity/plugins" },
  { method: "POST", path: "/api/antigravity/chat" },
  { method: "POST", path: "/api/antigravity/chat/cancel" },
  { method: "POST", path: "/api/integrations/antigravity/launch" },
  { method: "POST", path: "/api/integrations/antigravity/remote/start" },
  { method: "POST", path: "/api/integrations/antigravity/remote/stop" }
];

const HOME_ASSURANCES = ["paired-device", "home-mfa", "home-passkey", "passkey"];

function extractBoundaryRegex() {
  const match = SERVER_MJS.match(
    /if \(\(\(level === 2 && (\/\^\\\/api\\\/\([^)]+\)\(\?:\\\/\|\$\)\/)\.test\(url\.pathname\)\)/
  );
  assert.ok(match, "Expected HOME/device boundary regex in server.mjs");
  return new RegExp(match[1].slice(1, -1));
}

function simulateAuthBoundary({ method, path, basicAuthenticated, ownerSession, ssoSession = null, pairedDevice = false }) {
  if (!basicAuthenticated && !ownerSession && !ssoSession) {
    return { status: 401, error: "Authentication required" };
  }
  const level = accessLevel(path, method);
  const boundaryRegex = extractBoundaryRegex();
  if (
    level === 2 &&
    boundaryRegex.test(path) &&
    !HOME_ASSURANCES.includes(ownerSession?.assurance) &&
    !pairedDevice
  ) {
    return { status: 403, error: "device-required" };
  }
  const denied = checkWorkspaceAccess(level, method, path, ownerSession);
  if (denied) {
    return { status: 403, error: denied };
  }
  return { status: 200, ok: true };
}

test("server.mjs HOME auth boundary regex matches all Antigravity routes", () => {
  const regex = extractBoundaryRegex();
  for (const route of ANTIGRAVITY_ROUTES) {
    assert.equal(accessLevel(route.path, route.method), 2, `${route.method} ${route.path} should be level 2`);
    assert.ok(regex.test(route.path), `${route.method} ${route.path} must be protected by HOME/device boundary`);
  }
});

test("all Antigravity routes reject unauthenticated requests with 401", () => {
  for (const route of ANTIGRAVITY_ROUTES) {
    const res = simulateAuthBoundary({ ...route, basicAuthenticated: false, ownerSession: null });
    assert.equal(res.status, 401, `${route.method} ${route.path}`);
  }
});

test("all Antigravity routes reject expired HOME sessions (resolved to null) with 401", () => {
  for (const route of ANTIGRAVITY_ROUTES) {
    // externalAuth.session(req) returns null for expired sessions.
    const expiredSession = null;
    const res = simulateAuthBoundary({ ...route, basicAuthenticated: false, ownerSession: expiredSession });
    assert.equal(res.status, 401, `${route.method} ${route.path}`);
  }
});

test("all Antigravity routes reject basic-only auth without HOME assurance or paired device with 403", () => {
  for (const route of ANTIGRAVITY_ROUTES) {
    const res = simulateAuthBoundary({ ...route, basicAuthenticated: true, ownerSession: null, pairedDevice: false });
    assert.equal(res.status, 403, `${route.method} ${route.path}`);
    assert.equal(res.error, "device-required");
  }
});

test("all Antigravity routes allow valid HOME sessions", () => {
  const now = Date.now();
  for (const assurance of HOME_ASSURANCES) {
    for (const route of ANTIGRAVITY_ROUTES) {
      const res = simulateAuthBoundary({
        ...route,
        basicAuthenticated: false,
        ownerSession: { assurance, createdAt: now, passkeyAt: now }
      });
      assert.equal(res.status, 200, `${assurance} ${route.method} ${route.path}`);
    }
  }
});
