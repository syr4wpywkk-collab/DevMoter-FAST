import test from "node:test";
import assert from "node:assert/strict";
import { pairingTarget, validatePairingResponse, renderTerminalQr, issueTerminalPairing } from "../cli/pairing-qr.mjs";

const origin = "https://devmoter.example.test";
const link = origin + "/#devmoter-pair=" + "A".repeat(43);
const payload = () => ({ pairingUrl: link, expiresAt: Date.now() + 299000 });
const auth = { username: "owner", password: "fixture-password" };

test("pairing permits local API with configured HTTPS origin but rejects remote HTTP and cross-origin HTTPS", () => {
  assert.equal(pairingTarget("http://127.0.0.1:8787", origin).origin.origin, origin);
  assert.equal(pairingTarget(origin).base.origin, origin);
  for (const [base, target] of [["http://remote.test", origin], [origin, "https://other.test"], ["http://localhost:8787"], ["https://user:pass@devmoter.example.test"], [origin + "/path"]]) {
    assert.throws(() => pairingTarget(base, target));
  }
});

test("validates server link and expiry before rendering", () => {
  assert.equal(validatePairingResponse(payload(), origin), link);
  for (const invalid of [link.replace(origin, "https://other.test"), origin, link.replace("#", "?"), link + "\n", link.replace("/#", "/path#")]) {
    assert.throws(() => validatePairingResponse({ ...payload(), pairingUrl: invalid }, origin));
  }
  assert.throws(() => validatePairingResponse({ ...payload(), expiresAt: Date.now() - 1 }, origin));
  assert.throws(() => validatePairingResponse({ ...payload(), expiresAt: Date.now() + 360000 }, origin));
  const qr = renderTerminalQr(link);
  const rows = qr.text.split("\n").map(row => row.replace(/\x1b\[[0-9;]*m/g, ""));
  assert.ok(qr.columns >= 29);
  assert.ok(rows.every(row => row.length === qr.columns));
  assert.ok(rows[0].trim() === "");
  assert.ok(rows[1].trim() === "");
});

test("terminal requests real pairing API without redirect or printing raw credentials", async () => {
  let output = "";
  await issueTerminalPairing({
    baseUrl: "http://127.0.0.1:8787", publicOrigin: origin, auth, deviceToken: "fixture-device",
    stdout: { isTTY: true, columns: 100, write: s => { output += s; } },
    fetchImpl: async (url, opts) => {
      assert.equal(url.href, "http://127.0.0.1:8787/api/pairings");
      assert.equal(opts.method, "POST");
      assert.equal(opts.redirect, "error");
      assert.equal(opts.headers.origin, origin);
      assert.equal(opts.headers["x-devmoter-device-token"], "fixture-device");
      assert.equal(opts.headers.authorization, "Basic " + Buffer.from("owner:fixture-password").toString("base64"));
      return Response.json(payload(), { status: 201 });
    }
  });
  assert.ok(output.includes("Scan with DevMoter mobile"));
  assert.ok(output.includes("\x1b["));
  for (const secret of [link, "fixture-password", "fixture-device"]) assert.ok(!output.includes(secret));
});

test("rejects noninteractive output before making request and does not bypass denied authorization", async () => {
  let calls = 0;
  const args = {
    baseUrl: origin, auth, stdout: { isTTY: false, write: () => assert.fail("unexpected output") },
    fetchImpl: async () => { calls++; return Response.json({ error: "secret" }, { status: 401 }); }
  };
  await assert.rejects(issueTerminalPairing(args), /interactive terminal/);
  assert.equal(calls, 0);
  await assert.rejects(issueTerminalPairing({ ...args, stdout: { ...args.stdout, isTTY: true } }), /HTTP 401/);
  assert.equal(calls, 1);
});
