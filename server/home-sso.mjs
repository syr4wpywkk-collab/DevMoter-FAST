import { createHash, randomBytes } from "node:crypto";
import { readCookie } from "./cookies.mjs";

const PREFIX = "/api/auth/home-sso/";
const COOKIE = "__Host-dm_fast_sso_flow";
const HEX = /^[a-f0-9]{64}$/;
const CODE = /^dmfsc_[a-f0-9]{64}$/;
const GRANT = /^dmfsg_[a-f0-9]{64}$/;
const random = () => randomBytes(32).toString("hex");
const hash = value => createHash("sha256").update(value).digest("hex");
const cookie = (value, age) => COOKIE + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=" + age;
function origin(raw) {
  if (typeof raw !== "string" || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(raw)) return null;
  try {
    const u = new URL(raw);
    return /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(u.hostname) && u.port !== "0" ? u.origin : null;
  } catch { return null; }
}
async function readForm(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded" || Number(req.headers["content-length"] || 0) > 2048) return null;
  let total = 0; const chunks = [];
  for await (const c of req) {
    const b = Buffer.from(c); total += b.length;
    if (total > 2048) return null;
    chunks.push(b);
  }
  const p = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  if ([...p.keys()].length !== 2 || p.getAll("state").length !== 1 || p.getAll("code").length !== 1 || !HEX.test(p.get("state") || "") || !CODE.test(p.get("code") || "")) return null;
  return { state: p.get("state"), code: p.get("code") };
}
export function isHomeSsoSession(session) {
  return session?.provider === "devmoter" && ["home-mfa", "home-passkey"].includes(session.assurance);
}

/** End an already authorized native response when the parent or local session ends. */
export function watchHomeSsoResponse(res, verify, intervalMs = 1000) {
  let timer, stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    res.off("close", stop);
    res.off("finish", stop);
  };
  const schedule = () => {
    if (stopped || res.destroyed || res.writableEnded) { stop(); return; }
    timer = setTimeout(async () => {
      let allowed = false;
      try { allowed = await verify() === true; } catch {}
      if (stopped || res.destroyed || res.writableEnded) { stop(); return; }
      if (!allowed) { stop(); res.destroy(); return; }
      schedule();
    }, intervalMs);
    timer.unref?.();
  };
  res.once("close", stop);
  res.once("finish", stop);
  schedule();
  return stop;
}

export function createHomeSsoFlow({ homeOrigin, fastOrigin, owner, request, externalAuth, now = Date.now }) {
  const home = origin(homeOrigin), fast = origin(fastOrigin);
  const configured = !!home && !!fast && new URL(home).hostname !== new URL(fast).hostname && /^[a-zA-Z0-9._-]{1,64}$/.test(owner || "") && typeof request === "function";
  const bound = new Map();
  const clean = () => { for (const [id,p] of bound) if (p.expires <= now()) bound.delete(id); };
  const available = req => configured && req.headers.host === new URL(fast).host;
  const deny = (res, status = 403) => { res.statusCode = status; res.setHeader("Content-Type", "text/plain; charset=utf-8"); res.setHeader("Cache-Control", "no-store"); res.end("HOME sign-in unavailable. Return to FAST and sign in again."); };
  return {
    available,
    async verify(id) {
      clean();
      const b = bound.get(id);
      if (!configured || !b) return false;
      // Coalesce only an in-flight check, never cache an allow decision.
      if (!b.checking) b.checking = Promise.resolve().then(() => request("verify", { grant: b.grant })).catch(() => null)
        .finally(() => { b.checking = null; });
      const v = await b.checking;
      const ok = v?.active === true && v.owner === owner && bound.get(id) === b;
      if (!ok && bound.get(id) === b) bound.delete(id);
      return ok;
    },
    async end(id) {
      const b = bound.get(id);
      bound.delete(id);
      if (b) await request("end", { grant: b.grant });
    },
    async handle(req, res, url) {
      if (!available(req) || url.search) return deny(res, 404);
      res.setHeader("Cache-Control", "no-store");
      const part = url.pathname.slice(PREFIX.length);
      try {
        if (part === "start" && req.method === "GET") {
          const state = random(), proof = random();
          const target = new URL("/api/home/v1/workspaces/fast-sso/authorize", home);
          target.searchParams.set("state", state);
          target.searchParams.set("challenge", hash(proof));
          res.setHeader("Set-Cookie", cookie(state + "." + proof, 180));
          res.statusCode = 303; res.setHeader("Location", target.href); res.end(); return;
        }
        if (req.method !== "POST") return deny(res, 405);
        if (part === "callback") {
          if (req.headers.origin !== home) return deny(res);
          const data = await readForm(req);
          if (!data) return deny(res, 400);
          // Cross-origin form landing never creates a session. A subsequent same-origin
          // request must prove possession of the original host-only flow cookie.
          const nonce = random();
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Referrer-Policy", "origin");
          res.setHeader("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'nonce-" + nonce + "'");
          res.end('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>FAST認証</title><form id="finish" method="post" action="' + PREFIX + 'finish"><input type="hidden" name="state" value="' + data.state + '"><input type="hidden" name="code" value="' + data.code + '"><button type="submit">FASTを開く</button></form><script nonce="' + nonce + '">document.getElementById("finish").submit()</script></html>');
          return;
        }
        if (part !== "finish" || req.headers.origin !== fast || (req.headers["sec-fetch-site"] !== undefined && req.headers["sec-fetch-site"] !== "same-origin")) return deny(res);
        const data = await readForm(req);
        const [state, proof, extra] = String(readCookie(req, COOKIE) || "").split(".");
        res.setHeader("Set-Cookie", cookie("", 0));
        if (!data || extra !== undefined || !HEX.test(state || "") || !HEX.test(proof || "") || data.state !== state) return deny(res);
        clean();
        if (bound.size >= 128) return deny(res, 429);
        const reply = await request("redeem", { code: data.code, state, proof });
        if (reply?.owner !== owner || reply?.mfa !== true || typeof reply.grant !== "string" || !GRANT.test(reply.grant)) return deny(res);
        let result;
        try {
          result = await externalAuth.createSession(req, { provider: "devmoter", subject: owner, login: owner, name: owner }, { assurance: "home-mfa" });
          bound.set(result.session.id, { grant: reply.grant, expires: Math.min(result.session.expiresAt, now() + 12 * 60 * 60 * 1000) });
        } catch {
          await request("end", { grant: reply.grant }); return deny(res, 503);
        }
        res.setHeader("Set-Cookie", [result.cookie, cookie("", 0)]);
        res.statusCode = 303; res.setHeader("Location", "/"); res.end();
      } catch { return deny(res, 503); }
    }
  };
}
