import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { createFixedWindowLimiter } from "./rate-limit.mjs";

const TTL = 300000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[0-9a-f-]{36}$/;
const hash = value => createHash("sha256").update(value).digest();
const secret = () => randomBytes(32).toString("base64url");
const fail = (status, message) => Object.assign(new Error(message), { status });
const valid = (value, pattern) => typeof value === "string" && pattern.test(value);
function sameHash(value, digest) {
  return Boolean(digest && timingSafeEqual(hash(value), digest));
}
export function configuredMobileOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
}

export function createMobileLogin({ origin, now = Date.now } = {}) {
  const records = new Map();
  function prune() {
    for (const [id, record] of records) if (record.expiresAt <= now()) records.delete(id);
  }
  function byId(id) {
    prune();
    const record = valid(id, ID) && records.get(id);
    if (!record) throw fail(404, "Pairing is invalid or expired");
    return record;
  }
  function bySecret(token, field) {
    prune();
    if (!valid(token, TOKEN)) throw fail(400, "Pairing is invalid or expired");
    for (const record of records.values()) if (sameHash(token, record[field])) return record;
    throw fail(400, "Pairing is invalid or expired");
  }
  return {
    issue() {
      if (!configuredMobileOrigin(origin)) throw fail(409, "Configure an HTTPS public origin first");
      prune();
      if (records.size >= 8) throw fail(429, "Too many active connection requests");
      const id = randomUUID(), token = secret(), expiresAt = now() + TTL;
      records.set(id, { id, qrHash: hash(token), claimHash: null, code: null, state: "issued", expiresAt });
      return { pairingId: id, pairingUrl: origin + "/pair.html#devmoter-connect=" + token, expiresAt };
    },
    begin(token) {
      const record = bySecret(token, "qrHash");
      if (record.state !== "issued") throw fail(400, "Pairing is invalid or expired");
      const claim = secret();
      record.qrHash = null;
      record.claimHash = hash(claim);
      record.code = String(randomInt(100000, 1000000));
      record.state = "pending";
      return { claim, code: record.code, expiresAt: record.expiresAt };
    },
    status(id) {
      const record = byId(id);
      return { state: record.state, expiresAt: record.expiresAt };
    },
    approve(id, code) {
      const record = byId(id);
      if (record.state !== "pending") throw fail(409, "No pending phone confirmation");
      if (!valid(code, /^\d{6}$/) || !timingSafeEqual(hash(code), hash(record.code))) {
        records.delete(record.id);
        throw fail(403, "Confirmation did not match; issue a new QR");
      }
      record.state = "approved";
      record.code = null;
      return { ok: true };
    },
    redeem(claim) {
      const record = bySecret(claim, "claimHash");
      if (record.state !== "approved") return false;
      // Consume before the first await in the caller; parallel redeems cannot win.
      records.delete(record.id);
      return true;
    },
    cancel(id) {
      const record = byId(id);
      records.delete(record.id);
      return { ok: true };
    }
  };
}

// The only pre-login routes are begin/redeem with high-entropy credentials.
// Issuance, inspection and approval require direct host-local owner auth.
export function createMobileLoginHandler({
  origin, enabled, localRequest, clientIp, readJson, json, jsonWithCookie,
  issueSession, now = Date.now
}) {
  const registry = createMobileLogin({ origin, now });
  const limit = createFixedWindowLimiter({ windowMs: 60000, perKey: 60, global: 300, maxKeys: 256, now });
  const local = new Set(["issue", "status", "approve", "cancel"]);
  const remote = new Set(["begin", "redeem"]);
  return async function handle(req, res, url) {
    if (!url.pathname.startsWith("/api/mobile-login/")) return false;
    const action = url.pathname.slice("/api/mobile-login/".length);
    try {
      if (!local.has(action) && !remote.has(action)) throw fail(404, "Unknown mobile pairing endpoint");
      if (req.method !== "POST" || url.search) throw fail(405, "Use POST without query parameters");
      if (!enabled || !origin) throw fail(403, "Host pairing login is unavailable; use existing sign-in");
      if (req.headers.origin !== origin) throw fail(403, "Cross-origin pairing rejected");
      if (String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") throw fail(415, "JSON required");
      if (local.has(action)) {
        if (req.basicAuthStatus !== "ok" || !localRequest(req) ||
            req.headers.forwarded || req.headers["x-forwarded-port"] ||
            req.headers["x-devmoter-cli"] !== "mobile-login") throw fail(403, "Direct host CLI owner authorization required");
      } else {
        let hostOrigin = "";
        try { hostOrigin = new URL("https://" + req.headers.host).origin; } catch {}
        if (hostOrigin !== origin) throw fail(403, "Pairing host does not match configured HTTPS origin");
        const result = limit(clientIp(req));
        if (!result.ok) throw fail(429, "Too many pairing requests; try again later");
      }
      const data = await readJson(req, 2048);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw fail(400, "JSON object required");
      if (action === "issue") json(res, 201, registry.issue());
      else if (action === "status") json(res, 200, registry.status(data.id));
      else if (action === "approve") json(res, 200, registry.approve(data.id, data.code));
      else if (action === "cancel") json(res, 200, registry.cancel(data.id));
      else if (action === "begin") json(res, 200, registry.begin(data.token));
      else if (!registry.redeem(data.claim)) json(res, 202, { state: "pending" });
      else {
        const cookies = await issueSession(req);
        jsonWithCookie(res, 200, { state: "connected" }, cookies);
      }
    } catch (error) {
      const status = Number(error?.status || 400);
      // Do not echo request data, tokens, or unexpected storage error details.
      json(res, status, { error: status >= 500 ? "Mobile pairing is temporarily unavailable" : error?.status ? error.message : "Mobile pairing failed" });
    }
    return true;
  };
}
