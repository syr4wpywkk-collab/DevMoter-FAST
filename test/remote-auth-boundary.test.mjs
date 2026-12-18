import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("webhook and explicit login endpoints are routed before the owner auth boundary", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const serverStart = source.indexOf("const server = http.createServer");
  const webhook = source.indexOf('url.pathname === "/api/control/events/github"', serverStart);
  const login = source.indexOf("LOGIN_ASSETS.has(url.pathname)", serverStart);
  const publicStatic = source.indexOf("PUBLIC_STATIC_PATHS.has(url.pathname)", serverStart);
  const publicAuth = source.indexOf('url.pathname.startsWith("/api/auth/")', serverStart);
  const auth = source.indexOf("if (!basicAuthenticated && !ownerSession && !ssoSession)", serverStart);
  const origin = source.indexOf("requireSameOriginMutation(req, res, DEVMOTER_PUBLIC_ORIGIN)", auth);
  const passkey = source.indexOf("await passkeyRoute(req, res, url)", auth);
  const control = source.indexOf("await controlRoute(req, res, url)", serverStart);

  assert.ok(webhook > serverStart && webhook < login);
  assert.ok(login < publicStatic && publicStatic < publicAuth && publicAuth < auth);
  assert.ok(auth < origin);
  assert.ok(origin < passkey);
  assert.ok(passkey < control);
  assert.equal(source.indexOf('url.pathname === "/api/control/events/github"', webhook + 1), -1);

  // The pre-auth login exemption is exactly the login and mobile pairing files, served from public/.
  const mapStart = source.indexOf("const LOGIN_ASSETS = new Map([");
  const mapEnd = source.indexOf("]);", mapStart);
  assert.ok(mapStart >= 0 && mapStart < serverStart);
  const loginPaths = [...source.slice(mapStart, mapEnd).matchAll(/\["(\/[^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(loginPaths.sort(), ["/login.html", "/login.js", "/pair.html", "/pair.js"]);
  assert.equal(source.indexOf("LOGIN_ASSETS.has(url.pathname)", login + 1), -1);

  // The pre-auth static allowlist is exact PWA paths only, and never an API route.
  const setStart = source.indexOf("const PUBLIC_STATIC_PATHS = new Set([");
  const setEnd = source.indexOf("]);", setStart);
  assert.ok(setStart >= 0 && setStart < serverStart);
  const publicPaths = [...source.slice(setStart, setEnd).matchAll(/"([^"]+)"/g)].map(match => match[1]);
  assert.deepEqual(publicPaths.sort(), ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/manifest.webmanifest", "/sw.js"]);
  assert.equal(source.indexOf("PUBLIC_STATIC_PATHS.has(url.pathname)", publicStatic + 1), -1);
});

test("control-plane task execution explicitly reuses backend context", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  assert.match(source, /context\?\.backendContext\?\.backend === "opencode"/);
  assert.match(source, /context\?\.backendContext\?\.backend === "codex"/);
  assert.match(source, /setBackendContext\?\.\(backendContext\)/);
  assert.match(source, /context: backendContext/);
});

test("passkey registration and control APIs stay behind owner auth and same-origin mutation checks", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const serverStart = source.indexOf("const server = http.createServer");
  const auth = source.indexOf("if (!basicAuthenticated && !ownerSession && !ssoSession)", serverStart);
  const origin = source.indexOf("requireSameOriginMutation(req, res, DEVMOTER_PUBLIC_ORIGIN)", auth);
  const passkey = source.indexOf("await passkeyRoute(req, res, url)", auth);
  const control = source.indexOf("await controlRoute(req, res, url)", serverStart);
  assert.ok(passkey > auth && passkey > origin);
  assert.ok(control > auth && control > origin);
});


test("only passkey sign-in and logout endpoints bypass the owner gate", async () => {
  const source = await readFile(new URL("../server.mjs", import.meta.url), "utf8");
  const start = source.indexOf("const publicPasskeyLogin = ");
  const end = source.indexOf("const basicAuthenticated", start);
  const whitelist = source.slice(start, end);
  assert.match(whitelist, /passkey\/login\/options/);
  assert.match(whitelist, /passkey\/login\/verify/);
  assert.doesNotMatch(whitelist, /passkey\/register/);
  assert.match(whitelist, /requireSameOriginMutation/);
});
