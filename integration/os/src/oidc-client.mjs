import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { normalizeLoopbackOrigin } from './loopback.mjs';
import {
  normalizeHttpsHostHeader,
  normalizeTailnetHttpsOrigin,
  parseTailnetSsoConfig,
  tailnetSuffixOfHost,
} from './tailnet.mjs';
import { getProductTopology } from './topology.mjs';

export const OIDC_LOGIN_PATH = '/auth/oidc/login';
export const OIDC_CALLBACK_PATH = '/auth/oidc/callback';
export const OIDC_LOGOUT_PATH = '/auth/oidc/logout';
export const OIDC_SESSION_PATH = '/auth/oidc/session';

export const MAX_PASS_TTL_SECONDS = 300;
const TX_TTL_MS = 120_000;
const MAX_PENDING_TXS = 128;
const MAX_SESSIONS = 128;
const REFRESH_LEEWAY_MS = 30_000;
const JWKS_CACHE_MS = 60_000;

function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromBase64Url(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) return null;
  try {
    return Buffer.from(str, 'base64url');
  } catch {
    return null;
  }
}

function safeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function generatePkcePair() {
  const verifier = toBase64Url(randomBytes(32));
  const challenge = toBase64Url(createHash('sha256').update(verifier, 'ascii').digest());
  return { verifier, challenge };
}

export function parseCookies(header) {
  const out = new Map();
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || out.has(name)) continue;
    out.set(name, part.slice(idx + 1).trim());
  }
  return out;
}

function sanitizeReturnTo(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
    return '/';
  }
  try {
    const u = new URL(raw, 'http://127.0.0.1');
    if (u.origin !== 'http://127.0.0.1') return '/';
    return `${u.pathname}${u.search}`;
  } catch {
    return '/';
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendRedirect(res, location, cookies = []) {
  const headers = {
    location,
    'cache-control': 'no-store',
    pragma: 'no-cache',
  };
  if (cookies.length > 0) {
    headers['set-cookie'] = cookies;
  }
  res.writeHead(302, headers);
  res.end();
}

export function verifyOidcJwt(jwt, jwks, options = {}) {
  const {
    issuer,
    audience,
    nonce = null,
    tokenUse = null,
    nowSec = Math.floor(Date.now() / 1000),
    maxTtlSec = MAX_PASS_TTL_SECONDS,
  } = options;

  if (typeof jwt !== 'string') return { ok: false, reason: 'malformed_jwt' };
  const parts = jwt.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_jwt' };

  const [hB64, pB64, sB64] = parts;
  const hBuf = fromBase64Url(hB64);
  const pBuf = fromBase64Url(pB64);
  const sBuf = fromBase64Url(sB64);
  if (!hBuf || !pBuf || !sBuf) return { ok: false, reason: 'invalid_base64url' };

  let header;
  let claims;
  try {
    header = JSON.parse(hBuf.toString('utf8'));
    claims = JSON.parse(pBuf.toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  if (!header || typeof header !== 'object' || header.alg !== 'EdDSA' || typeof header.kid !== 'string') {
    return { ok: false, reason: 'unsupported_alg' };
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
    return { ok: false, reason: 'invalid_claims' };
  }

  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const jwk = keys.find(
    (k) => k && k.kid === header.kid && k.kty === 'OKP' && k.crv === 'Ed25519' && typeof k.x === 'string'
  );
  if (!jwk) return { ok: false, reason: 'unknown_kid' };

  let publicKey;
  try {
    publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x },
      format: 'jwk',
    });
  } catch {
    return { ok: false, reason: 'invalid_jwk' };
  }

  const signingInput = Buffer.from(`${hB64}.${pB64}`, 'ascii');
  let validSig = false;
  try {
    validSig = cryptoVerify(null, signingInput, publicKey, sBuf);
  } catch {
    validSig = false;
  }
  if (!validSig) return { ok: false, reason: 'invalid_signature' };

  if (issuer && claims.iss !== issuer) return { ok: false, reason: 'issuer_mismatch' };
  if (audience) {
    const audOk = Array.isArray(claims.aud) ? claims.aud.includes(audience) : claims.aud === audience;
    if (!audOk) return { ok: false, reason: 'audience_mismatch' };
  }
  if (typeof claims.exp !== 'number' || typeof claims.iat !== 'number') {
    return { ok: false, reason: 'missing_timestamps' };
  }
  if (claims.exp <= nowSec) return { ok: false, reason: 'token_expired' };
  if (claims.iat > nowSec + 60) return { ok: false, reason: 'token_future_iat' };
  if (claims.exp - claims.iat > maxTtlSec) return { ok: false, reason: 'ttl_exceeds_limit' };
  if (nonce !== null && !safeEqualString(claims.nonce, nonce)) {
    return { ok: false, reason: 'nonce_mismatch' };
  }
  if (tokenUse !== null && claims.token_use !== tokenUse) {
    return { ok: false, reason: 'token_use_mismatch' };
  }
  if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.sid !== 'string' || !claims.sid) {
    return { ok: false, reason: 'missing_subject' };
  }

  return { ok: true, claims };
}

export function oidcConfigFromEnv(productId, env = process.env, options = {}) {
  const ssoFlag = String(env?.DEVMOTER_SSO_ENABLED ?? '').trim().toLowerCase();
  const enabled = ssoFlag === '1' || ssoFlag === 'true' || options.forceEnabled === true;
  if (!enabled) return null;

  const rawSa =
    env?.DEVMOTER_SECURITY_AGENT_URL?.trim() ||
    env?.DEVMOTER_HOME_SECURITY_URL?.trim() ||
    'http://127.0.0.1:8801';
  const securityAgentUrl = normalizeLoopbackOrigin(rawSa);

  let productOrigin = options.productOrigin ? normalizeLoopbackOrigin(options.productOrigin) : null;
  let explicitOrigin = Boolean(productOrigin);
  if (!productOrigin) {
    const topo = getProductTopology(productId);
    const upper = String(productId).toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const explicitEnvUrl = env?.[`DEVMOTER_${upper}_URL`]?.trim() || '';
    if (explicitEnvUrl) explicitOrigin = true;
    const envUrl = explicitEnvUrl || topo?.baseUrl || '';
    productOrigin = normalizeLoopbackOrigin(envUrl);
  }

  const tailnetCfg = parseTailnetSsoConfig(env);
  const rawTailnetSa = options.tailnetSecurityOrigin ?? tailnetCfg.securityAgentOrigin;
  const tailnetSecurityOrigin = rawTailnetSa ? normalizeTailnetHttpsOrigin(rawTailnetSa) : null;
  const expectedTailnetSuffix = tailnetSecurityOrigin
    ? tailnetSuffixOfHost(new URL(tailnetSecurityOrigin).hostname)
    : tailnetCfg.tailnetSuffix;
  const rawTailnetProduct = options.tailnetProductOrigin ?? tailnetCfg.productOrigins.get(productId) ?? null;
  const tailnetProductOrigin = rawTailnetProduct
    ? normalizeTailnetHttpsOrigin(rawTailnetProduct, { expectedSuffix: expectedTailnetSuffix })
    : null;

  return {
    productId,
    securityAgentUrl,
    productOrigin,
    explicitOrigin,
    tailnetSecurityOrigin,
    tailnetProductOrigin,
  };
}

export function createOidcRelyingParty(config, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 3000;
  const nowFn = options.now ?? (() => Date.now());
  const refreshLeewayMs = options.refreshLeewayMs ?? REFRESH_LEEWAY_MS;
  const defaultLiveIntrospect = options.introspectOnRequest !== false;

  const productId = String(config?.productId || '').trim();
  const securityOrigin = config?.securityAgentUrl ? normalizeLoopbackOrigin(config.securityAgentUrl) : null;
  const productOrigin = config?.productOrigin ? normalizeLoopbackOrigin(config.productOrigin) : null;
  const productHost = productOrigin ? new URL(productOrigin).host : null;
  const productPort = productOrigin ? (new URL(productOrigin).port || '80') : '0';
  const explicitOrigin = config?.explicitOrigin !== false;
  const configured = Boolean(productId && securityOrigin && productOrigin);

  const rawTailnetSa = config?.tailnetSecurityOrigin ? normalizeTailnetHttpsOrigin(config.tailnetSecurityOrigin) : null;
  const saTailnetSuffix = rawTailnetSa ? tailnetSuffixOfHost(new URL(rawTailnetSa).hostname) : null;
  const tailnetProductOrigin = config?.tailnetProductOrigin
    ? normalizeTailnetHttpsOrigin(config.tailnetProductOrigin, { expectedSuffix: saTailnetSuffix })
    : null;
  const tailnetSecurityOrigin =
    rawTailnetSa && (!config?.tailnetProductOrigin || tailnetProductOrigin) ? rawTailnetSa : null;
  const tailnetProductHost = tailnetProductOrigin ? new URL(tailnetProductOrigin).host : null;

  const sessionCookieName = `devmoter_sso_${productId.replace(/[^a-z0-9_]/gi, '_')}_${productPort}`;
  const txCookieName = `devmoter_oidc_tx_${productId.replace(/[^a-z0-9_]/gi, '_')}_${productPort}`;
  const cookiePath = typeof options.cookiePath === 'string' && options.cookiePath.startsWith('/') ? options.cookiePath : '/';
  const redirectUri = productOrigin ? `${productOrigin}${OIDC_CALLBACK_PATH}` : null;

  const pendingTxs = new Map();
  const sessions = new Map();
  const refreshInFlight = new Map();
  let discoveryCache = null;
  let jwksCache = null;

  function prune() {
    const now = nowFn();
    for (const [k, v] of pendingTxs) {
      if (v.expiresAt <= now) pendingTxs.delete(k);
    }
    for (const [k, v] of sessions) {
      if (!v.refreshToken && v.expiresAtMs <= now) sessions.delete(k);
    }
  }

  async function fetchJsonSafe(url, init = {}) {
    const res = await fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  }

  async function discover(forceRefresh = false) {
    if (!configured || !securityOrigin) return null;
    const now = nowFn();
    if (!forceRefresh && discoveryCache && jwksCache && now - jwksCache.fetchedAt < JWKS_CACHE_MS) {
      return { discovery: discoveryCache.data, jwks: jwksCache.data };
    }
    try {
      const dRes = await fetchJsonSafe(`${securityOrigin}/.well-known/openid-configuration`);
      if (!dRes.ok || !dRes.data || dRes.data.issuer !== securityOrigin) return null;
      const jwksUri = normalizeLoopbackOrigin(dRes.data.jwks_uri)
        ? dRes.data.jwks_uri
        : `${securityOrigin}/.well-known/jwks.json`;
      const jRes = await fetchJsonSafe(jwksUri);
      if (!jRes.ok || !jRes.data || !Array.isArray(jRes.data.keys)) return null;
      discoveryCache = { data: dRes.data, fetchedAt: now };
      jwksCache = { data: jRes.data, fetchedAt: now };
      return { discovery: dRes.data, jwks: jRes.data };
    } catch {
      return null;
    }
  }

  async function introspectToken(token, { interactive = false } = {}) {
    if (!configured || !securityOrigin) return { reachable: false, active: false };
    try {
      const params = { token };
      if (interactive) params.interactive = '1';
      const body = new URLSearchParams(params).toString();
      const res = await fetchJsonSafe(`${securityOrigin}/v1/oidc/introspect`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!res.ok || !res.data || typeof res.data.active !== 'boolean') {
        return { reachable: true, active: false };
      }
      return { reachable: true, active: res.data.active, data: res.data };
    } catch {
      return { reachable: false, active: false };
    }
  }

  async function doRefreshSession(sidKey, session, { interactive = false } = {}) {
    const latest = sessions.get(sidKey) || session;
    if (!configured || !securityOrigin || !latest?.refreshToken) {
      sessions.delete(sidKey);
      return { ok: false, reason: 'no_refresh_token', unavailable: false };
    }
    try {
      const meta = await discover(true);
      if (!meta) {
        sessions.delete(sidKey);
        return { ok: false, reason: 'security_agent_unreachable', unavailable: true };
      }
      const params = {
        grant_type: 'refresh_token',
        client_id: productId,
        refresh_token: latest.refreshToken,
      };
      if (interactive) params.interactive = '1';
      const form = new URLSearchParams(params).toString();
      const res = await fetchJsonSafe(`${securityOrigin}/v1/oidc/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      });
      if (!res.ok || !res.data?.id_token || !res.data?.access_token) {
        sessions.delete(sidKey);
        return { ok: false, reason: res.data?.error || 'refresh_denied', unavailable: res.status >= 500 };
      }
      const nowSec = Math.floor(nowFn() / 1000);
      const idCheck = verifyOidcJwt(res.data.id_token, meta.jwks, {
        issuer: securityOrigin,
        audience: productId,
        nowSec,
      });
      if (!idCheck.ok) {
        sessions.delete(sidKey);
        return { ok: false, reason: idCheck.reason, unavailable: false };
      }
      const updated = {
        user: String(idCheck.claims.preferred_username || idCheck.claims.sub),
        sub: String(idCheck.claims.sub),
        sid: String(idCheck.claims.sid),
        mfa: idCheck.claims.mfa === true,
        isOwner: idCheck.claims.is_owner === true,
        idToken: res.data.id_token,
        accessToken: res.data.access_token,
        refreshToken: typeof res.data.refresh_token === 'string' ? res.data.refresh_token : null,
        expiresAtMs: Number(idCheck.claims.exp) * 1000,
      };
      sessions.set(sidKey, updated);
      return { ok: true, session: updated };
    } catch {
      sessions.delete(sidKey);
      return { ok: false, reason: 'security_agent_unreachable', unavailable: true };
    }
  }

  /** Deduplicate concurrent refreshes for the same session so refresh token rotation never races. */
  async function refreshSession(sidKey, session, { interactive = false } = {}) {
    const inFlight = refreshInFlight.get(sidKey);
    if (inFlight) {
      const res = await inFlight.promise;
      if (res.ok && interactive && !inFlight.interactive) {
        const live = await introspectToken(res.session.accessToken, { interactive: true });
        if (!live.reachable) {
          sessions.delete(sidKey);
          return { ok: false, reason: 'security_agent_unreachable', unavailable: true };
        }
        if (!live.active) {
          sessions.delete(sidKey);
          return { ok: false, reason: 'token_inactive', unavailable: false };
        }
        if (typeof live.data?.is_owner === 'boolean') {
          res.session.isOwner = live.data.is_owner;
        }
      }
      return res;
    }
    const promise = doRefreshSession(sidKey, session, { interactive }).finally(() => {
      refreshInFlight.delete(sidKey);
    });
    refreshInFlight.set(sidKey, { promise, interactive });
    return promise;
  }

  function loopbackHostnameForReq(req, fallbackHostname) {
    const rawHost = String(req?.headers?.host || '').trim().toLowerCase();
    if (rawHost.startsWith('localhost:') || rawHost === 'localhost') return 'localhost';
    if (rawHost.startsWith('127.0.0.1:') || rawHost === '127.0.0.1') return '127.0.0.1';
    if (rawHost.startsWith('[::1]:') || rawHost === '[::1]') return '[::1]';
    return fallbackHostname;
  }

  function effectivePortForReq(req) {
    if (!explicitOrigin && req?.socket?.localPort) {
      return String(req.socket.localPort);
    }
    return productPort;
  }

  function hostMatchesPort(rawHostHeader, expectedPort) {
    const raw = String(rawHostHeader || '').trim().toLowerCase();
    if (!raw) return true;
    try {
      const u = new URL(`http://${raw}`);
      if (!normalizeLoopbackOrigin(u.origin)) return false;
      const port = u.port || '80';
      return port === String(expectedPort);
    } catch {
      return false;
    }
  }

  function isTailnetRequestHost(rawHostHeader) {
    if (!tailnetProductHost || !rawHostHeader) return false;
    const normalized = normalizeHttpsHostHeader(String(rawHostHeader));
    return normalized !== null && normalized === tailnetProductHost;
  }

  function resolveRequestTransport(req) {
    const rawHost = req?.headers?.host;
    if (!rawHost) {
      return { valid: true, viaTailnet: false, origin: productOrigin, secure: false };
    }
    if (isTailnetRequestHost(rawHost)) {
      return { valid: true, viaTailnet: true, origin: tailnetProductOrigin, secure: true };
    }
    if (hostMatchesPort(rawHost, effectivePortForReq(req))) {
      return { valid: true, viaTailnet: false, origin: productOrigin, secure: false };
    }
    return { valid: false, viaTailnet: false, origin: null, secure: false };
  }

  async function startLogin(req, res, { returnTo = '/' } = {}) {
    if (!configured || !securityOrigin || !redirectUri) {
      return sendJson(res, 503, { error: 'sso_not_configured' });
    }
    const transport = resolveRequestTransport(req);
    if (!transport.valid) {
      return sendJson(res, 421, { error: 'host_mismatch' });
    }
    if (transport.viaTailnet && !tailnetSecurityOrigin) {
      return sendJson(res, 503, { error: 'tailnet_sso_not_configured' });
    }
    const meta = await discover();
    if (!meta) {
      return sendJson(res, 503, { error: 'security_agent_unavailable' });
    }
    prune();
    if (pendingTxs.size >= MAX_PENDING_TXS) {
      return sendJson(res, 429, { error: 'too_many_pending_logins' });
    }

    let effectiveRedirectUri;
    let authUrl;
    if (transport.viaTailnet) {
      effectiveRedirectUri = `${tailnetProductOrigin}${OIDC_CALLBACK_PATH}`;
      authUrl = new URL('/v1/oidc/authorize', tailnetSecurityOrigin);
    } else {
      const reqLoopbackHost = loopbackHostnameForReq(req, new URL(productOrigin).hostname);
      const effectiveRedirect = new URL(redirectUri);
      effectiveRedirect.hostname = reqLoopbackHost;
      effectiveRedirect.port = effectivePortForReq(req);
      effectiveRedirectUri = effectiveRedirect.toString();
      authUrl = new URL(meta.discovery.authorization_endpoint || `${securityOrigin}/v1/oidc/authorize`);
      if (reqLoopbackHost === 'localhost' || reqLoopbackHost === '127.0.0.1') {
        authUrl.hostname = reqLoopbackHost;
      }
    }

    const txId = toBase64Url(randomBytes(24));
    const state = toBase64Url(randomBytes(24));
    const nonce = toBase64Url(randomBytes(24));
    const { verifier, challenge } = generatePkcePair();
    pendingTxs.set(txId, {
      state,
      nonce,
      verifier,
      redirectUri: effectiveRedirectUri,
      returnTo: sanitizeReturnTo(returnTo),
      expiresAt: nowFn() + TX_TTL_MS,
    });

    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', productId);
    authUrl.searchParams.set('redirect_uri', effectiveRedirectUri);
    authUrl.searchParams.set('scope', 'openid profile');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('nonce', nonce);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const secureAttr = transport.secure ? '; Secure' : '';
    const txCookie = `${txCookieName}=${txId}; Path=${OIDC_CALLBACK_PATH}; HttpOnly; SameSite=Lax; Max-Age=120${secureAttr}`;
    sendRedirect(res, authUrl.toString(), [txCookie]);
  }

  async function handleCallback(req, res, url) {
    if (!configured || !securityOrigin || !redirectUri) {
      return sendJson(res, 503, { error: 'sso_not_configured' });
    }
    const transport = resolveRequestTransport(req);
    if (!transport.valid) {
      return sendJson(res, 421, { error: 'host_mismatch' });
    }
    if (transport.viaTailnet && !tailnetSecurityOrigin) {
      return sendJson(res, 503, { error: 'tailnet_sso_not_configured' });
    }
    prune();
    const cookies = parseCookies(req.headers.cookie);
    const txId = cookies.get(txCookieName);
    const secureAttr = transport.secure ? '; Secure' : '';
    const clearTx = `${txCookieName}=; Path=${OIDC_CALLBACK_PATH}; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`;

    const errorParam = url.searchParams.get('error');
    if (errorParam) {
      if (txId) pendingTxs.delete(txId);
      return sendJson(res, 401, { error: errorParam }, { 'set-cookie': clearTx });
    }

    const code = url.searchParams.get('code') || '';
    const state = url.searchParams.get('state') || '';
    const tx = txId ? pendingTxs.get(txId) : null;
    if (txId) pendingTxs.delete(txId);
    if (!tx || tx.expiresAt <= nowFn() || !code || !safeEqualString(tx.state, state)) {
      return sendJson(res, 400, { error: 'invalid_oidc_state' }, { 'set-cookie': clearTx });
    }

    const meta = await discover(true);
    if (!meta) {
      return sendJson(res, 503, { error: 'security_agent_unavailable' }, { 'set-cookie': clearTx });
    }

    let tokenRes;
    try {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: productId,
        code,
        redirect_uri: tx.redirectUri || redirectUri,
        code_verifier: tx.verifier,
      }).toString();
      tokenRes = await fetchJsonSafe(meta.discovery.token_endpoint || `${securityOrigin}/v1/oidc/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
      });
    } catch {
      return sendJson(res, 503, { error: 'security_agent_unavailable' }, { 'set-cookie': clearTx });
    }

    if (!tokenRes.ok || !tokenRes.data?.id_token || !tokenRes.data?.access_token) {
      return sendJson(
        res,
        tokenRes.status >= 500 ? 503 : 401,
        { error: tokenRes.data?.error || 'token_exchange_failed' },
        { 'set-cookie': clearTx }
      );
    }

    const nowSec = Math.floor(nowFn() / 1000);
    const idCheck = verifyOidcJwt(tokenRes.data.id_token, meta.jwks, {
      issuer: securityOrigin,
      audience: productId,
      nonce: tx.nonce,
      nowSec,
    });
    if (!idCheck.ok) {
      return sendJson(res, 401, { error: `invalid_id_token:${idCheck.reason}` }, { 'set-cookie': clearTx });
    }

    if (sessions.size >= MAX_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) sessions.delete(oldestKey);
    }

    const sessionId = toBase64Url(randomBytes(32));
    sessions.set(sessionId, {
      user: String(idCheck.claims.preferred_username || idCheck.claims.sub),
      sub: String(idCheck.claims.sub),
      sid: String(idCheck.claims.sid),
      mfa: idCheck.claims.mfa === true,
      isOwner: idCheck.claims.is_owner === true,
      idToken: tokenRes.data.id_token,
      accessToken: tokenRes.data.access_token,
      refreshToken: typeof tokenRes.data.refresh_token === 'string' ? tokenRes.data.refresh_token : null,
      expiresAtMs: Number(idCheck.claims.exp) * 1000,
    });

    const sessCookie = `${sessionCookieName}=${sessionId}; Path=${cookiePath}; HttpOnly; SameSite=Lax${secureAttr}`;
    sendRedirect(res, tx.returnTo, [clearTx, sessCookie]);
  }

  async function resolveSession(req, { requireLiveIntrospect = defaultLiveIntrospect } = {}) {
    if (!configured || !securityOrigin) {
      return { ok: false, status: 503, error: 'sso_not_configured', clearCookie: false, secure: false };
    }
    const transport = resolveRequestTransport(req);
    if (productHost && req.headers.host && !transport.valid) {
      return { ok: false, status: 421, error: 'host_mismatch', clearCookie: false, secure: false };
    }
    if (transport.viaTailnet && !tailnetSecurityOrigin) {
      return { ok: false, status: 503, error: 'tailnet_sso_not_configured', clearCookie: false, secure: true };
    }
    prune();

    // 1. Bearer access_token path (API / service-to-service / CLI).
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const bearer = authHeader.slice('Bearer '.length).trim();
      const meta = await discover();
      if (!meta) {
        return { ok: false, status: 503, error: 'security_agent_unavailable', clearCookie: false };
      }
      const nowSec = Math.floor(nowFn() / 1000);
      const check = verifyOidcJwt(bearer, meta.jwks, {
        issuer: securityOrigin,
        audience: productId,
        tokenUse: 'access',
        nowSec,
      });
      if (!check.ok) {
        return { ok: false, status: 401, error: `invalid_bearer_token:${check.reason}`, clearCookie: false };
      }
      let liveIsOwner = null;
      if (requireLiveIntrospect) {
        const isBackground = req.headers['x-devmoter-background'] === '1' || req.headers['x-devmoter-passive'] === '1';
        const isInteractiveMutation = !isBackground && !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase());
        const live = await introspectToken(bearer, { interactive: isInteractiveMutation });
        if (!live.reachable) {
          return { ok: false, status: 503, error: 'security_agent_unavailable', clearCookie: false };
        }
        if (!live.active) {
          return { ok: false, status: 401, error: 'token_inactive', clearCookie: false };
        }
        if (typeof live.data?.is_owner === 'boolean') {
          liveIsOwner = live.data.is_owner;
        }
      }
      return {
        ok: true,
        session: {
          user: String(check.claims.preferred_username || check.claims.sub),
          sub: String(check.claims.sub),
          sid: String(check.claims.sid),
          mfa: check.claims.mfa === true,
          isOwner: typeof liveIsOwner === 'boolean' ? liveIsOwner : check.claims.is_owner === true,
          expiresAtMs: Number(check.claims.exp) * 1000,
        },
      };
    }

    // 2. Browser RP session cookie path (port-scoped cookie name + host binding).
    const cookies = parseCookies(req.headers.cookie);
    const sidKey = cookies.get(sessionCookieName);
    const existing = sidKey ? sessions.get(sidKey) : null;
    const now = nowFn();

    if (existing) {
      if (existing.expiresAtMs - now > refreshLeewayMs) {
        if (requireLiveIntrospect) {
          const isBackground = req.headers['x-devmoter-background'] === '1' || req.headers['x-devmoter-passive'] === '1';
          const isInteractiveMutation = !isBackground && !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase());
          const live = await introspectToken(existing.accessToken, { interactive: isInteractiveMutation });
          if (!live.reachable) {
            sessions.delete(sidKey);
            return { ok: false, status: 503, error: 'security_agent_unavailable', clearCookie: true };
          }
          if (!live.active) {
            sessions.delete(sidKey);
          } else {
            return {
              ok: true,
              session: {
                user: existing.user,
                sub: existing.sub,
                sid: existing.sid,
                mfa: existing.mfa,
                isOwner: typeof live.data?.is_owner === 'boolean' ? live.data.is_owner : existing.isOwner === true,
                expiresAtMs: existing.expiresAtMs,
              },
            };
          }
        } else {
          return {
            ok: true,
            session: {
              user: existing.user,
              sub: existing.sub,
              sid: existing.sid,
              mfa: existing.mfa,
              isOwner: existing.isOwner === true,
              expiresAtMs: existing.expiresAtMs,
            },
          };
        }
      } else {
        // Short-lived pass expired or within leeway: must refresh with Security Agent (fail-closed if down).
        const isBackground = req.headers['x-devmoter-background'] === '1' || req.headers['x-devmoter-passive'] === '1';
        const isInteractiveMutation = !isBackground && !['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase());
        const refreshed = await refreshSession(sidKey, existing, { interactive: isInteractiveMutation });
        if (refreshed.ok) {
          return {
            ok: true,
            session: {
              user: refreshed.session.user,
              sub: refreshed.session.sub,
              sid: refreshed.session.sid,
              mfa: refreshed.session.mfa,
              isOwner: refreshed.session.isOwner === true,
              expiresAtMs: refreshed.session.expiresAtMs,
            },
          };
        }
        if (refreshed.unavailable) {
          return { ok: false, status: 503, error: 'security_agent_unavailable', clearCookie: true };
        }
      }
    }

    return { ok: false, status: 401, error: 'sso_required', clearCookie: false };
  }

  async function authenticateUpgrade(req, { requireLiveIntrospect = defaultLiveIntrospect } = {}) {
    const result = await resolveSession(req, { requireLiveIntrospect });
    if (result.ok) return { ok: true, session: result.session };
    if (result.status === 401) {
      const meta = await discover(true);
      if (!meta) return { ok: false, status: 503, error: 'security_agent_unavailable' };
    }
    return { ok: false, status: result.status, error: result.error };
  }

  async function authenticateRequest(req, res, { autoRedirectHtml = true, requireLiveIntrospect = defaultLiveIntrospect } = {}) {
    const result = await resolveSession(req, { requireLiveIntrospect });
    if (result.ok) return result.session;

    const transport = resolveRequestTransport(req);
    const secureAttr = transport.secure ? '; Secure' : '';
    const clearSess = `${sessionCookieName}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`;
    if (result.status === 503 || result.status === 421) {
      sendJson(res, result.status, { error: result.error }, result.clearCookie ? { 'set-cookie': clearSess } : {});
      return null;
    }
    if (result.error !== 'sso_required') {
      sendJson(res, result.status, { error: result.error });
      return null;
    }

    // Unauthenticated: for HTML page navigations, seamlessly start OIDC SSO redirect if Security Agent is up.
    const accept = String(req.headers.accept || '');
    if (autoRedirectHtml && req.method === 'GET' && accept.includes('text/html')) {
      const reqUrl = new URL(req.url || '/', productOrigin);
      const returnTo = sanitizeReturnTo(`${reqUrl.pathname}${reqUrl.search}`);
      await startLogin(req, res, { returnTo });
      return null;
    }

    const meta = await discover(true);
    if (!meta) {
      sendJson(res, 503, { error: 'security_agent_unavailable' });
      return null;
    }
    sendJson(res, 401, { error: 'sso_required', loginUrl: OIDC_LOGIN_PATH });
    return null;
  }

  async function handleLogout(req, res) {
    const transport = resolveRequestTransport(req);
    if (productHost && req.headers.host && !transport.valid) {
      return sendJson(res, 421, { error: 'host_mismatch' });
    }
    const cookies = parseCookies(req.headers.cookie);
    const sidKey = cookies.get(sessionCookieName);
    const existing = sidKey ? sessions.get(sidKey) : null;
    if (sidKey) sessions.delete(sidKey);
    const secureAttr = transport.secure ? '; Secure' : '';
    const clearSess = `${sessionCookieName}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0${secureAttr}`;
    const accept = String(req.headers.accept || '');
    if (configured && securityOrigin && productOrigin && req.method === 'GET' && accept.includes('text/html') && existing?.idToken) {
      if (transport.viaTailnet) {
        if (tailnetSecurityOrigin && tailnetProductOrigin) {
          const logoutUrl = new URL('/v1/oidc/logout', tailnetSecurityOrigin);
          const postLogout = new URL('/', tailnetProductOrigin);
          logoutUrl.searchParams.set('id_token_hint', existing.idToken);
          logoutUrl.searchParams.set('post_logout_redirect_uri', postLogout.toString());
          sendRedirect(res, logoutUrl.toString(), [clearSess]);
          return;
        }
      } else {
        const reqLoopbackHost = loopbackHostnameForReq(req, new URL(productOrigin).hostname);
        const logoutUrl = new URL('/v1/oidc/logout', securityOrigin);
        if (reqLoopbackHost === 'localhost' || reqLoopbackHost === '127.0.0.1') {
          logoutUrl.hostname = reqLoopbackHost;
        }
        const postLogout = new URL('/', productOrigin);
        postLogout.hostname = reqLoopbackHost;
        postLogout.port = effectivePortForReq(req);
        logoutUrl.searchParams.set('id_token_hint', existing.idToken);
        logoutUrl.searchParams.set('post_logout_redirect_uri', postLogout.toString());
        sendRedirect(res, logoutUrl.toString(), [clearSess]);
        return;
      }
    }
    sendJson(res, 200, { ok: true }, { 'set-cookie': clearSess });
  }

  async function handleRequest(req, res, url, opts = {}) {
    const skipPaths = opts.skipPaths ?? [];
    const pathname = url.pathname;

    if (pathname === OIDC_LOGIN_PATH && req.method === 'GET') {
      const returnTo = sanitizeReturnTo(url.searchParams.get('returnTo') || '/');
      await startLogin(req, res, { returnTo });
      return { handled: true, session: null };
    }
    if (pathname === OIDC_CALLBACK_PATH && req.method === 'GET') {
      await handleCallback(req, res, url);
      return { handled: true, session: null };
    }
    if (pathname === OIDC_LOGOUT_PATH && (req.method === 'GET' || req.method === 'POST')) {
      await handleLogout(req, res);
      return { handled: true, session: null };
    }
    if (pathname === '/v1/oidc' || pathname.startsWith('/v1/oidc/')) {
      sendJson(res, 404, { error: 'not_found' });
      return { handled: true, session: null };
    }
    if (pathname === OIDC_SESSION_PATH && req.method === 'GET') {
      const session = await authenticateRequest(req, res, {
        autoRedirectHtml: false,
        requireLiveIntrospect: opts.requireLiveIntrospect ?? defaultLiveIntrospect,
      });
      if (session) {
        sendJson(res, 200, {
          authenticated: true,
          product: productId,
          user: session.user,
          sub: session.sub,
          sid: session.sid,
          mfa: session.mfa,
          expiresAt: new Date(session.expiresAtMs).toISOString(),
        });
      }
      return { handled: true, session };
    }

    if (skipPaths.some((p) => (typeof p === 'string' ? pathname === p : p.test(pathname)))) {
      return { handled: false, session: null };
    }

    const session = await authenticateRequest(req, res, {
      autoRedirectHtml: opts.autoRedirectHtml !== false,
      requireLiveIntrospect: opts.requireLiveIntrospect ?? defaultLiveIntrospect,
    });
    if (!session) {
      return { handled: true, session: null };
    }
    return { handled: false, session };
  }

  return {
    configured,
    productId,
    securityOrigin,
    productOrigin,
    tailnetSecurityOrigin,
    tailnetProductOrigin,
    tailnetProductHost,
    isTailnetHost: isTailnetRequestHost,
    sessionCookieName,
    discover,
    introspectToken,
    startLogin,
    handleCallback,
    authenticateRequest,
    authenticateUpgrade,
    handleLogout,
    handleRequest,
  };
}
