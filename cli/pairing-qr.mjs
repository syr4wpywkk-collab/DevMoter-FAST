import qrcode from "../vendor/qrcode-generator/qrcode.mjs";

function rootUrl(value, message) {
  let url;
  try { url = new URL(String(value || "")); } catch { throw new Error(message); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error(message);
  return url;
}

function loopback(url) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function pairingTarget(baseUrl, publicOrigin) {
  const base = rootUrl(baseUrl, "Use a server root URL without credentials or a path");
  if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback(base))) {
    throw new Error("Pairing requests require HTTPS or local loopback HTTP");
  }
  const origin = rootUrl(publicOrigin || base.origin, "Specify the configured HTTPS origin with --origin");
  if (origin.protocol !== "https:") throw new Error("Specify the configured HTTPS origin with --origin");
  if (base.origin !== origin.origin && !(base.protocol === "http:" && loopback(base))) {
    throw new Error("Remote API and pairing origin must match");
  }
  return { base, origin };
}

export function validatePairingResponse(payload, origin, now = Date.now()) {
  const raw = payload?.pairingUrl;
  if (typeof raw !== "string" || raw.length > 512 || /[\u0000-\u0020\u007f]/.test(raw)) throw new Error("Server did not return a valid HTTPS pairing link");
  let url;
  try { url = new URL(raw); } catch { throw new Error("Server returned an invalid pairing link"); }
  if (url.origin !== origin || url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || !/^#devmoter-pair=[A-Za-z0-9_-]{43}$/.test(url.hash)) {
    throw new Error("Server returned an invalid or mismatched pairing link");
  }
  if (!Number.isFinite(payload.expiresAt) || payload.expiresAt <= now || payload.expiresAt > now + 300000) {
    throw new Error("Pairing expiry is invalid; check the server clock");
  }
  return url.href;
}

export function renderTerminalQr(link) {
  const qr = qrcode(0, "M");
  qr.addData(link, "Byte");
  qr.make();
  const n = qr.getModuleCount();
  const dark = (y, x) => y >= 0 && x >= 0 && y < n && x < n && qr.isDark(y, x);
  const colors = ["\x1b[47m ", "\x1b[37;40m▀", "\x1b[30;47m▀", "\x1b[40m "];
  const lines = [];
  for (let y = -4; y < n + 4; y += 2) {
    let row = "";
    for (let x = -4; x < n + 4; x += 1) {
      row += colors[(dark(y, x) ? 2 : 0) + (dark(y + 1, x) ? 1 : 0)];
    }
    lines.push(row + "\x1b[0m");
  }
  return { text: lines.join("\n"), columns: n + 8 };
}

export async function issueTerminalPairing({ baseUrl, publicOrigin, auth, deviceToken, stdout, fetchImpl = globalThis.fetch }) {
  if (!stdout.isTTY) throw new Error("Use an interactive terminal; pairing credentials must not be redirected to logs");
  const { base, origin } = pairingTarget(baseUrl, publicOrigin);
  if (!auth?.password) throw new Error("Owner authentication is required; configure the existing CLI password file");
  const headers = {
    accept: "application/json",
    origin: origin.origin,
    authorization: "Basic " + Buffer.from(auth.username + ":" + auth.password, "utf8").toString("base64")
  };
  if (deviceToken) headers["x-devmoter-device-token"] = deviceToken;
  let response;
  try {
    response = await fetchImpl(new URL("/api/pairings", base), {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(15000)
    });
  } catch { throw new Error("Pairing request failed; check server connectivity and HTTPS settings"); }
  if (!response.ok) {
    throw new Error("Pairing rejected (HTTP " + response.status + "); check owner login, passkey policy, trusted device and configured public origin");
  }
  let payload;
  try { payload = await response.json(); } catch { throw new Error("Invalid pairing response"); }
  const link = validatePairingResponse(payload, origin.origin);
  const qr = renderTerminalQr(link);
  if (stdout.columns && stdout.columns < qr.columns) throw new Error("Terminal is too narrow; widen it and issue a new QR");
  stdout.write("Scan with DevMoter mobile. Complete normal owner login and confirm device registration.\n");
  stdout.write(qr.text + "\n");
  stdout.write("One use, expires within 5 minutes. Do not share or record this QR.\n");
}
