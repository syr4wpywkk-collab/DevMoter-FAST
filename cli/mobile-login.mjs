import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { renderTerminalQr } from "./pairing-qr.mjs";

export function localMobileTarget(value, publicOrigin) {
  let base, origin;
  try { base = new URL(value); origin = new URL(publicOrigin); } catch { throw new Error("Specify local --url and configured HTTPS --origin"); }
  const clean = url => !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
  if (!clean(base) || base.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)) throw new Error("connect requires a direct loopback HTTP API");
  if (!clean(origin) || origin.protocol !== "https:") throw new Error("Use the configured HTTPS --origin");
  return { base, origin: origin.origin };
}

export async function connectMobile({ baseUrl, publicOrigin, auth, stdin, stdout, fetchImpl = globalThis.fetch }) {
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Use an interactive host terminal");
  const { base, origin } = localMobileTarget(baseUrl, publicOrigin);
  if (!auth?.password) throw new Error("Host owner credentials are required");
  const headers = { "content-type": "application/json", accept: "application/json", origin,
    "x-devmoter-cli": "mobile-login",
    authorization: "Basic " + Buffer.from(auth.username + ":" + auth.password).toString("base64") };
  async function call(action, data = {}) {
    let response;
    try {
      response = await fetchImpl(new URL("/api/mobile-login/" + action, base), {
        method: "POST", headers, body: JSON.stringify(data), redirect: "error", signal: AbortSignal.timeout(10000)
      });
    } catch { throw new Error("Cannot reach the local DevMoter API; check --url and service readiness"); }
    if (!response.ok) throw new Error("Mobile pairing " + action + " rejected (HTTP " + response.status + "). Check origin, host authentication and passkey policy.");
    return response.json();
  }
  const issued = await call("issue");
  const id = issued?.pairingId;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) throw new Error("Invalid pairing response");
  let approved = false;
  try {
    const raw = issued.pairingUrl;
    if (typeof raw !== "string" || raw.length > 512 || /[\u0000-\u0020\u007f]/.test(raw)) throw new Error("Invalid pairing link");
    const link = new URL(raw);
    if (link.origin !== origin || link.username || link.password || link.pathname !== "/pair.html" || link.search || !/^#devmoter-connect=[A-Za-z0-9_-]{43}$/.test(link.hash)) throw new Error("Invalid pairing link");
    const deadline = issued.expiresAt;
    if (!Number.isFinite(deadline) || deadline <= Date.now() || deadline > Date.now() + 300000) throw new Error("Invalid pairing expiry");
    const qr = renderTerminalQr(link.href);
    if (stdout.columns && stdout.columns < qr.columns) throw new Error("Terminal is too narrow");
    stdout.write("Scan in DevMoter and confirm the server. This grants owner access only after you approve the phone code.\n" + qr.text + "\n");
    let pending = false;
    while (Date.now() < deadline) {
      const result = await call("status", { id });
      if (result.state === "pending") { pending = true; break; }
      if (result.state !== "issued") throw new Error("Pairing state changed unexpectedly");
      await delay(1500);
    }
    if (!pending || Date.now() >= deadline) throw new Error("QR expired");
    const reader = createInterface({ input: stdin, output: stdout });
    let code;
    try {
      code = (await reader.question("Enter the 6-digit confirmation code displayed on YOUR phone (blank cancels): ", { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) })).trim();
    } finally { reader.close(); }
    if (!/^\d{6}$/.test(code)) throw new Error("Pairing cancelled");
    await call("approve", { id, code });
    approved = true;
    stdout.write("Approved. The phone will finish registration automatically.\n");
  } finally {
    if (!approved) await call("cancel", { id }).catch(() => {});
  }
}
