import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";

const source = await readFile(new URL("../public/login.html", import.meta.url), "utf8");
const scriptSource = await readFile(new URL("../public/login.js", import.meta.url), "utf8");

function makeDom(status, search = "") {
  const dom = new JSDOM(source, { url: "https://devmoter.test/login.html" + search, runScripts: "outside-only", pretendToBeVisual: true });
  dom.window.fetch = async path => ({
    ok: true,
    async json() { assert.equal(path, "/api/auth/status"); return status; }
  });
  assert.equal(dom.window.document.querySelector('script[src="/login.js"]')?.getAttribute("defer"), "");
  dom.window.eval(scriptSource);
  return dom;
}

test("login screen makes GitHub the primary method and offers a registered passkey next", async t => {
  const dom = makeDom({ authenticated: false, providers: {
    passkey: { configured: true, linked: true, available: true },
    github: { configured: true, linked: true, available: true },
    microsoft: { configured: false, linked: false, available: false }
  } });
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  const buttons = [...dom.window.document.querySelectorAll("#providers button")];
  assert.deepEqual(buttons.map(button => button.dataset.provider), ["github", "passkey"]);
  assert.equal(buttons[0].classList.contains("primary"), true);
  assert.equal(dom.window.document.querySelector("#recovery").open, false);
  assert.equal(dom.window.document.querySelector("#providers").textContent.includes("Coming soon"), false);
  assert.equal(dom.window.document.querySelector("#providers").textContent.includes("Microsoft"), false);
});

test("configured but unlinked methods stay off the login screen and open recovery", async t => {
  const dom = makeDom({ authenticated: false, providers: {
    passkey: { available: false }, github: { configured: true, linked: false },
    microsoft: { configured: true, linked: false }
  } });
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(dom.window.document.querySelectorAll("#providers button").length, 0);
  assert.equal(dom.window.document.querySelector("#providers").hidden, true);
  assert.equal(dom.window.document.querySelector("#otherOptionsDivider").hidden, true);
  assert.equal(dom.window.document.querySelector("#recovery").open, true);
  assert.match(dom.window.document.querySelector("#message").textContent, /local recovery/i);
});

test("only linked OAuth methods are offered next to each other", async t => {
  const dom = makeDom({ authenticated: false, providers: {
    passkey: { available: false }, github: { configured: true, linked: true },
    microsoft: { configured: false, linked: false }
  } });
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  const buttons = [...dom.window.document.querySelectorAll("#providers button")];
  assert.deepEqual(buttons.map(button => button.dataset.provider), ["github"]);
  assert.equal(buttons[0].classList.contains("primary"), true);
  assert.equal(dom.window.document.querySelector("#recovery").open, false);
});

test("OAuth success query cannot bypass an outstanding Passkey check", async t => {
  const dom = makeDom({ authenticated: false, stepUpRequired: true, providers: {
    passkey: { available: true }, microsoft: { configured: true, linked: true }
  } }, "?signin=success");
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual([...dom.window.document.querySelectorAll("#providers button")].map(button => button.dataset.provider), ["passkey"]);
  assert.equal(dom.window.document.querySelector("#recovery").hidden, true);
  assert.match(dom.window.document.querySelector("#message").textContent, /additional Passkey check/);
});

test("local recovery sign-in that still needs a Passkey stays on login and offers only the Passkey check", async t => {
  const dom = new JSDOM(source, { url: "https://devmoter.test/login.html", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const providers = { passkey: { available: true }, github: { configured: true, linked: true }, microsoft: { configured: true, linked: true } };
  const requests = [];
  let signedIn = false;
  dom.window.fetch = async (path, init = {}) => {
    requests.push([init.method || "GET", path]);
    if (path === "/api/auth/local/login") { signedIn = true; return { ok: true, async json() { return { ok: true }; } }; }
    assert.equal(path, "/api/auth/status");
    const status = signedIn
      ? { authenticated: false, ownerAuthenticated: true, stepUpRequired: true, providers }
      : { authenticated: false, providers };
    return { ok: true, async json() { return status; } };
  };
  const redirects = [];
  dom.window.eval(scriptSource.replace(/location\.replace\(/g, "__redirect(").replace(/^/, "const __redirect = target => window.__redirects.push(target);\n"));
  dom.window.__redirects = redirects;
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  document.querySelector("#password").value = "recovery-secret";
  document.querySelector("#localLogin").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(requests.map(([method, path]) => `${method} ${path}`), ["GET /api/auth/status", "POST /api/auth/local/login", "GET /api/auth/status"]);
  assert.deepEqual(redirects, [], "a step-up session must not redirect into the app (and bounce back)");
  assert.equal(document.querySelector("#password").value, "", "the recovery password is cleared after use");
  assert.deepEqual([...document.querySelectorAll("#providers button")].map(button => button.dataset.provider), ["passkey"]);
  assert.match(document.querySelector("#message").textContent, /additional Passkey check/);
});

test("login screen hides all unconfigured providers and opens recovery", async t => {
  const dom = makeDom({ authenticated: false, providers: {
    passkey: { available: false }, github: { configured: false }, microsoft: { configured: false }
  } });
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(dom.window.document.querySelectorAll("#providers button").length, 0);
  assert.equal(dom.window.document.querySelector("#recovery").open, true);
  assert.match(dom.window.document.querySelector("#message").textContent, /local recovery/i);
});

test("recovery and responsive/accessibility UI avoid setup secrets and horizontal fixed widths", () => {
  const document = new JSDOM(source).window.document;
  assert.equal(document.querySelector("#username").value, "devmoter");
  assert.equal(document.querySelector("#recovery").open, false);
  assert.equal(/DEVMOTER_[A-Z0-9_]+/.test(document.body.textContent), false);
  assert.equal(/Apple|Coming soon/.test(document.body.textContent), false);
  assert.match(source, /safe-area-inset/);
  assert.match(source, /prefers-color-scheme:\s*dark/);
  assert.match(source, /prefers-reduced-motion/);
  assert.match(source, /:focus-visible/);
  assert.match(source, /min-height:\s*48px/);
  assert.match(source, /max-width:\s*340px/);
});

test("remote desktop browsers see recovery only as a pointer to the PC", async t => {
  const dom = makeDom({ authenticated: false, localRecovery: { available: false }, providers: {
    passkey: { available: false }, github: { configured: true, linked: false }
  } });
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  assert.equal(document.querySelector("#recovery").open, true);
  assert.equal(document.querySelector("#recoveryForm").hidden, true);
  assert.equal(document.querySelector("#recoveryRemote").hidden, false);
  assert.match(document.querySelector("#message").textContent, /only on the PC/);
});

test("local recovery uses the configured username and its summary reads as a fallback", async t => {
  const dom = makeDom({ authenticated: false, localRecovery: { available: true, username: "owner" }, providers: {
    passkey: { available: false }, github: { configured: true, linked: true }
  } });
  t.after(() => dom.window.close());
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  assert.equal(document.querySelector("#username").value, "owner");
  assert.equal(document.querySelector("#recoveryForm").hidden, false);
  assert.equal(document.querySelector("#recoverySummary").textContent, "Can't sign in?");
});

test("phones away from the PC are told to sign in with the QR code only", async t => {
  const dom = new JSDOM(source, { url: "https://devmoter.test/login.html", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  dom.window.matchMedia = query => ({ matches: query === "(pointer: coarse)" });
  dom.window.fetch = async () => ({ ok: true, async json() { return { authenticated: false, mobileQrLogin: true, localRecovery: { available: false }, providers: {
    passkey: { available: true }, github: { configured: true, linked: true }
  } }; } });
  dom.window.eval(scriptSource);
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  assert.equal(document.querySelectorAll("#providers button").length, 0);
  assert.equal(document.querySelector("#mobileQr").hidden, false);
  assert.equal(document.querySelector("#recovery").hidden, true);
});

test("a suggested passkey is offered after sign-in instead of redirecting, and Not now remembers the choice", async t => {
  const dom = new JSDOM(source, { url: "https://devmoter.test/login.html", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  dom.window.PublicKeyCredential = function PublicKeyCredential() {};
  dom.window.fetch = async () => ({ ok: true, async json() { return { authenticated: true, passkeySuggested: true, providers: { passkey: { available: true } } }; } });
  const redirects = [];
  dom.window.__redirects = redirects;
  dom.window.eval(scriptSource.replace(/location\.replace\(/g, "__redirect(").replace(/^/, "const __redirect = target => window.__redirects.push(target);\n"));
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  assert.deepEqual(redirects, []);
  assert.equal(document.querySelector("#passkeyOffer").hidden, false);
  document.querySelector("#skipPasskey").click();
  assert.deepEqual(redirects, ["/"]);
  assert.equal(dom.window.localStorage.getItem("devmoter-passkey-offer-skipped"), "1");
});

test("a locked recovery attempt says how long to wait", async t => {
  const dom = new JSDOM(source, { url: "https://devmoter.test/login.html", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  dom.window.fetch = async path => path === "/api/auth/local/login"
    ? { ok: false, status: 429, headers: { get: name => name === "retry-after" ? "600" : null }, async json() { return { error: "Too many authentication attempts. Try again later." }; } }
    : { ok: true, async json() { return { authenticated: false, providers: { github: { configured: true, linked: true } } }; } };
  dom.window.eval(scriptSource);
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  document.querySelector("#password").value = "recovery-secret";
  document.querySelector("#localLogin").click();
  await new Promise(resolve => setTimeout(resolve, 0));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(document.querySelector("#message").textContent, /Try again in 10 min/);
});

test("phones keep linked methods when the host cannot issue QR sign-ins", async t => {
  const dom = new JSDOM(source, { url: "https://devmoter.test/login.html", runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  dom.window.matchMedia = query => ({ matches: query === "(pointer: coarse)" });
  dom.window.fetch = async () => ({ ok: true, async json() { return { authenticated: false, mobileQrLogin: false, localRecovery: { available: false }, providers: {
    github: { configured: true, linked: true }
  } }; } });
  dom.window.eval(scriptSource);
  await new Promise(resolve => setTimeout(resolve, 0));
  const document = dom.window.document;
  assert.deepEqual([...document.querySelectorAll("#providers button")].map(button => button.dataset.provider), ["github"]);
  assert.equal(document.querySelector("#mobileQr").hidden, true);
});
