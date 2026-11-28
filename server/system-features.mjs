import { makePairingQR, isPairingToken } from "./pairing-qr.mjs";
import { diagnosePublicOrigin } from "./origin-diagnostics.mjs";
import { readCookie } from "./cookies.mjs";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedRequestOrigin } from "./auth.mjs";
import { createClientIpResolver, parseTrustedProxies } from "./auth-guard.mjs";
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  randomUUID,
  sign,
  timingSafeEqual
} from "node:crypto";

// Pairing codes are 6-digit numbers (900,000 values, 100000..999999) valid for
// PAIRING_TTL_MS (5 minutes). Failed claim attempts are throttled per caller IP
// (MAX_PAIRING_ATTEMPTS = 5 failed guesses per 5-minute PAIRING_CLAIM_WINDOW_MS)
// with a global cap of MAX_PAIRING_CLAIM_CALLERS (256) distinct failing callers
// per window, bounding total brute-force guesses across all sources without
// ever deleting or invalidating active pairing codes on failed guesses.
const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_PAIRINGS = 16;
const MAX_PAIRING_ATTEMPTS = 5;
const PAIRING_CLAIM_WINDOW_MS = PAIRING_TTL_MS;
const MAX_PAIRING_CLAIM_CALLERS = 256;
const VISIBLE_TTL_MS = 45 * 1000;
const NOTIFY_DEDUPE_MS = 30 * 1000;
const DEVICE_COOKIE_NAME = "devmoter_device";
const DEVICE_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

function base64url(buffer) {
  return Buffer.from(buffer).toString("base64url");
}

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function safeEqualHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== 64 || right.length !== 64) {
    return false;
  }
  try {
    return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
  } catch {
    return false;
  }
}

// Build identifiers come from the environment, so only echo values that look
// like a plain commit SHA / tag / build number; anything else is reported as null.
export function safeBuildId(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/.test(text) ? text : null;
}

// Build id of the web bundle this host serves, written by `vite build` (dist/build.json).
// The bundle the host serves lives next to server.mjs, not in the launch directory.
const SERVED_DIST_DIR = fileURLToPath(new URL("../dist/", import.meta.url));

async function readDistBuildId(distDir) {
  try {
    const manifest = JSON.parse(await readFile(join(distDir, "build.json"), "utf8"));
    return safeBuildId(manifest?.build);
  } catch {
    return null;
  }
}

const AUTH_FAILURE_PATTERN = /unauthori[sz]ed|forbidden|not logged in|login required|authentication (?:failed|required)/i;
const TIMEOUT_FAILURE_PATTERN = /timed? ?out|timeout|operation was aborted/i;
const OFFLINE_FAILURE_PATTERN = /ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|fetch failed|socket hang up/i;
const OFFLINE_LAUNCH_CODES = new Set(["not_installed", "not_executable", "failed"]);

// Maps a failed backend health result to the guidance category shown in Settings > Diagnostics (#472).
// Anything that is not clearly recognised stays "unknown"; nothing is inferred.
export function classifyBackendFailure(health) {
  const status = Number(health?.status);
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 504) return "timeout";
  const error = typeof health?.error === "string" ? health.error : "";
  if (TIMEOUT_FAILURE_PATTERN.test(error)) return "timeout";
  if (OFFLINE_FAILURE_PATTERN.test(error) || OFFLINE_LAUNCH_CODES.has(health?.code)) return "offline";
  if (AUTH_FAILURE_PATTERN.test(error)) return "auth";
  return "unknown";
}

// One row of the backend connection list (#468). Carries no error text, paths or credentials.
export function summarizeConnection(id, health, checkedAt) {
  const online = health && typeof health === "object" ? health.online : undefined;
  const state = online === true ? "connected" : online === false ? "failed" : "unknown";
  const status = Number(health?.status);
  return {
    id,
    state,
    failure: state === "failed" ? classifyBackendFailure(health) : null,
    httpStatus: state === "failed" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    checkedAt: state === "unknown" ? null : checkedAt
  };
}

function safeLabel(value, fallback = "Browser") {
  const text = String(value || fallback).replace(/[\r\n\t]/g, " ").trim();
  return (text || fallback).slice(0, 80);
}

async function readJsonFile(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return fallback;
    throw new Error("DevMoter system state is unreadable or malformed: " + path);
  }
}

async function writeJsonFile(path, value) {
  await mkdir(join(path, ".."), { recursive: true }).catch(() => {});
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(tmp, path);
}


function deviceToken(req) {
  const header = req?.headers?.["x-devmoter-device-token"];
  const headerValue = Array.isArray(header) ? String(header[0] || "").trim() : String(header || "").trim();
  if (headerValue) return headerValue;
  return readCookie(req, DEVICE_COOKIE_NAME).trim();
}

export function deviceSessionCookie(req, token, maxAgeSeconds = DEVICE_COOKIE_MAX_AGE_SECONDS, options = {}) {
  const { publicOrigin = "", trustedProxies } = options;
  const secure = String(expectedRequestOrigin(req, publicOrigin, { trustedProxies }) || "").startsWith("https://");
  return [
    `${DEVICE_COOKIE_NAME}=${encodeURIComponent(String(token || ""))}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    secure ? "Secure" : "",
    `Max-Age=${Math.max(0, Number(maxAgeSeconds) || 0)}`
  ].filter(Boolean).join("; ");
}

function requestHostname(req) {
  const raw = String(req?.headers?.host || "").trim();
  if (!raw) return "";
  if (raw === "::1") return "::1";
  try {
    return new URL("http://" + raw).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return raw.replace(/^\[|\]$/g, "").toLowerCase();
  }
}

function isLocalBootstrapRequest(req) {
  const address = String(req.socket?.remoteAddress || "");
  const host = requestHostname(req);
  const forwarded = String(req.headers["x-forwarded-for"] || "").trim();
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").trim();
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").trim();
  const localAddress = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  const localHost = host === "127.0.0.1" || host === "localhost" || host === "::1";
  return localAddress && localHost && !forwarded && !forwardedHost && !forwardedProto;
}

async function commandStatus(name, args = ["--version"]) {
  const pathParts = String(process.env.PATH || "").split(":").filter(Boolean);
  let found = false;
  for (const dir of pathParts) {
    try {
      await access(join(dir, name), fsConstants.X_OK);
      found = true;
      break;
    } catch {
      // keep looking
    }
  }
  if (!found) return { available: false, version: null };

  try {
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    const result = await run(name, args, { timeout: 1500, maxBuffer: 16 * 1024 });
    const line = String(result.stdout || result.stderr || "").split(/\r?\n/).find(Boolean) || "";
    return { available: true, version: line.slice(0, 120) || null };
  } catch {
    return { available: true, version: null };
  }
}

// Web Push services the browsers DevMoter supports deliver through. A push
// subscription is only stored, and only ever contacted, on one of these hosts.
const PUSH_SERVICE_HOSTS = ["fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];

/** Normalized HTTPS push endpoint on a known push service, or null. */
export function pushEndpointUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.port) return null;
  const host = parsed.hostname.toLowerCase();
  if (!PUSH_SERVICE_HOSTS.some(service => host === service || host.endsWith("." + service))) return null;
  return `https://${host}${parsed.pathname}${parsed.search}`;
}

function publicKeyFromJwk(jwk) {
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  return base64url(Buffer.concat([Buffer.from([4]), x, y]));
}

function jwtForPush(endpoint, vapid) {
  const header = base64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = base64url(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: "mailto:devmoter@localhost"
  }));
  const unsigned = `${header}.${payload}`;
  const key = createPrivateKey({ key: vapid.privateJwk, format: "jwk" });
  const signature = sign("sha256", Buffer.from(unsigned), {
    key,
    dsaEncoding: "ieee-p1363"
  });
  return `${unsigned}.${base64url(signature)}`;
}

async function sendEmptyPush(subscription, vapid) {
  const endpoint = pushEndpointUrl(subscription.endpoint);
  if (!endpoint) throw new Error("Push subscription endpoint is not a known push service");
  const token = jwtForPush(endpoint, vapid);
  return fetch(endpoint, {
    method: "POST",
    headers: {
      TTL: "60",
      Urgency: "normal",
      Authorization: `vapid t=${token}, k=${vapid.publicKey}`
    },
    body: null,
    signal: AbortSignal.timeout(5000)
  });
}

// A last-used time is reported only when a real timestamp was recorded.
function storedTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function createSystemFeatures({
  stateDir,
  appRoot,
  distDir = SERVED_DIST_DIR,
  getProjects,
  getBackendHealth,
  host = "127.0.0.1",
  version = "0.0.0",
  pushSender = sendEmptyPush,
  onDeviceRevoked = async () => {},
  trustedProxies = parseTrustedProxies(process.env.DEVMOTER_TRUST_PROXY),
  publicOrigin = "",
  now = () => Date.now()
}) {
  const devicesFile = join(stateDir, "devices.json");
  const subscriptionsFile = join(stateDir, "push-subscriptions.json");
  const vapidFile = join(stateDir, "vapid.json");
  const pairings = new Map();
  const claimAttempts = new Map();
  const clientIp = createClientIpResolver({ trustedProxies });
  const pendingNotifications = new Map();
  const recentNotifications = new Map();
  let deviceMutationQueue = Promise.resolve();
  const recentDeviceUse = new Map();

  async function readDevices() {
    const data = await readJsonFile(devicesFile, { version: 1, devices: [] });
    return Array.isArray(data.devices) ? data.devices : [];
  }

  async function writeDevices(devices) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeJsonFile(devicesFile, { version: 1, devices });
  }

  async function updateDevices(mutator) {
    const operation = deviceMutationQueue.catch(() => {}).then(async () => {
      const devices = await readDevices();
      const result = await mutator(devices);
      await writeDevices(devices);
      return result;
    });
    deviceMutationQueue = operation;
    return operation;
  }

  async function authenticate(req, { optional = false } = {}) {
    const token = deviceToken(req);
    if (!token) {
      if (optional) return null;
      throw Object.assign(new Error("Trusted device token required"), { status: 401 });
    }

    const tokenHash = sha256(token);
    const devices = await readDevices();
    const index = devices.findIndex(device => safeEqualHex(device.tokenHash, tokenHash) && !device.revokedAt);
    if (index < 0) {
      if (optional) return null;
      throw Object.assign(new Error("Invalid or revoked device token"), { status: 401 });
    }

    const now = Date.now();
    recentDeviceUse.set(devices[index].id, now);
    return { ...devices[index], lastUsedAt: now, token };
  }

  async function isDeviceActive(deviceId) {
    if (typeof deviceId !== "string" || !deviceId) return false;
    const devices = await readDevices();
    return devices.some(device => device.id === deviceId && !device.revokedAt);
  }

  async function issueDevice(label, { requireNoActive = false, approvedByDeviceId = null } = {}) {
    const token = base64url(randomBytes(32));
    const device = {
      id: randomUUID(),
      label: safeLabel(label),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      tokenHash: sha256(token)
    };
    await updateDevices(devices => {
      if (requireNoActive && devices.some(item => !item.revokedAt)) {
        throw Object.assign(new Error("A trusted device already exists; use pairing instead"), { status: 409 });
      }
      if (approvedByDeviceId && !devices.some(item => item.id === approvedByDeviceId && !item.revokedAt)) {
        throw Object.assign(new Error("The pairing device has been revoked"), { status: 403 });
      }
      devices.push(device);
    });
    return { device, token };
  }

  async function bootstrapDevice(req, label) {
    if (!isLocalBootstrapRequest(req)) {
      throw Object.assign(new Error("First trusted device must be created from http://127.0.0.1 or http://localhost"), { status: 403 });
    }
    return issueDevice(label, { requireNoActive: true });
  }

  function deviceSummary(device, currentId = null) {
    const { tokenHash: _tokenHash, ...publicDevice } = device;
    return {
      ...publicDevice,
      lastUsedAt: storedTimestamp(recentDeviceUse.get(device.id)) ?? storedTimestamp(device.lastUsedAt),
      current: Boolean(currentId && device.id === currentId)
    };
  }

  async function listDevices(req) {
    const current = await authenticate(req);
    const devices = await readDevices();
    return {
      currentDeviceId: current.id,
      devices: devices
        .filter(device => !device.revokedAt)
        .map(device => deviceSummary(device, current.id))
    };
  }

  async function authenticateForRecovery(req, allowOwnerRecovery = false) {
    try {
      return await authenticate(req);
    } catch (error) {
      if (allowOwnerRecovery && error?.status !== 503) return null;
      throw error;
    }
  }

  async function createPairing(req, { allowOwnerRecovery = false } = {}) {
    const current = await authenticateForRecovery(req, allowOwnerRecovery);
    const currentNow = now();
    for (const [existingId, existing] of pairings) {
      if (existing.expiresAt <= currentNow) pairings.delete(existingId);
    }
    while (pairings.size >= MAX_ACTIVE_PAIRINGS) {
      const oldestKey = pairings.keys().next().value;
      if (!oldestKey) break;
      pairings.delete(oldestKey);
    }
    const code = String(randomInt(100000, 1000000));
    const id = randomUUID();
    const expiresAt = currentNow + PAIRING_TTL_MS;
    const origin = expectedRequestOrigin(req, publicOrigin, { trustedProxies });
    const qr = makePairingQR(origin);
    pairings.set(id, {
      id,
      codeHash: sha256(code),
      ...(qr ? { qrTokenHash: sha256(qr.token), qrOrigin: qr.origin } : {}),
      approvedByDeviceId: current?.id || null,
      createdAt: currentNow,
      expiresAt
    });
    return { pairingId: id, code, expiresAt, ...(qr ? { pairingUrl: qr.url, qrDataUrl: qr.dataUrl } : {}) };
  }

  function pruneClaimAttempts(currentNow) {
    for (const [key, entry] of claimAttempts) {
      if (currentNow - entry.firstFailedAt >= PAIRING_CLAIM_WINDOW_MS) {
        claimAttempts.delete(key);
      }
    }
  }

  async function claimPairing(code, label, req = null) {
    const currentNow = now();
    pruneClaimAttempts(currentNow);
    const callerKey = clientIp(req);
    const existingAttempt = claimAttempts.get(callerKey);
    if (existingAttempt && existingAttempt.count >= MAX_PAIRING_ATTEMPTS) {
      throw Object.assign(new Error("Too many failed pairing attempts; try again later"), { status: 429 });
    }

    const normalizedCode = String(code || "").trim();
    const codeHash = sha256(normalizedCode);
    const qrToken = isPairingToken(normalizedCode);
    const claimOrigin = qrToken ? expectedRequestOrigin(req, publicOrigin, { trustedProxies }) : null;
    for (const [id, pairing] of pairings) {
      if (pairing.expiresAt <= currentNow) {
        pairings.delete(id);
        continue;
      }
      const matches = qrToken
        ? Boolean(claimOrigin && pairing.qrOrigin === claimOrigin && safeEqualHex(pairing.qrTokenHash, codeHash))
        : /^\d{6}$/.test(normalizedCode) && safeEqualHex(pairing.codeHash, codeHash);
      if (!matches) continue;
      pairings.delete(id);
      claimAttempts.delete(callerKey);
      const issued = await issueDevice(label, { approvedByDeviceId: pairing.approvedByDeviceId });
      return {
        ...issued,
        approvedByDeviceId: pairing.approvedByDeviceId
      };
    }

    if (existingAttempt) {
      existingAttempt.count += 1;
    } else {
      if (claimAttempts.size >= MAX_PAIRING_CLAIM_CALLERS) {
        throw Object.assign(new Error("Too many failed pairing attempts; try again later"), { status: 429 });
      }
      claimAttempts.set(callerKey, { count: 1, firstFailedAt: currentNow });
    }
    throw Object.assign(new Error("Pairing code is invalid or expired"), { status: 400 });
  }

  async function revokeDevice(req, deviceId, { allowOwnerRecovery = false } = {}) {
    const current = await authenticateForRecovery(req, allowOwnerRecovery);
    await updateDevices(devices => {
      if (current && !devices.some(device => device.id === current.id && !device.revokedAt)) {
        throw Object.assign(new Error("Invalid or revoked device token"), { status: 401 });
      }
      const index = devices.findIndex(device => device.id === deviceId && !device.revokedAt);
      if (index < 0) throw Object.assign(new Error("Device not found"), { status: 404 });
      devices[index].revokedAt = Date.now();
    });
    recentDeviceUse.delete(deviceId);
    for (const [pairingId, pairing] of pairings) {
      if (pairing.approvedByDeviceId === deviceId) pairings.delete(pairingId);
    }
    await onDeviceRevoked(deviceId);

    const subscriptions = await readSubscriptions();
    await writeSubscriptions(subscriptions.filter(item => item.deviceId !== deviceId));
    return { ok: true, revokedCurrentDevice: Boolean(current && current.id === deviceId) };
  }

  async function readSubscriptions() {
    const data = await readJsonFile(subscriptionsFile, { version: 1, subscriptions: [] });
    return Array.isArray(data.subscriptions) ? data.subscriptions : [];
  }

  async function writeSubscriptions(subscriptions) {
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeJsonFile(subscriptionsFile, { version: 1, subscriptions });
  }

  async function getVapid() {
    const existing = await readJsonFile(vapidFile, null);
    if (existing?.privateJwk?.d && existing?.publicKey) return existing;

    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privateJwk = privateKey.export({ format: "jwk" });
    const publicJwk = publicKey.export({ format: "jwk" });
    const value = {
      createdAt: Date.now(),
      privateJwk,
      publicKey: publicKeyFromJwk(publicJwk)
    };
    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await writeJsonFile(vapidFile, value);
    return value;
  }

  async function pushPublicKey() {
    const vapid = await getVapid();
    return { publicKey: vapid.publicKey };
  }

  async function subscribePush(req, payload) {
    const current = await authenticate(req);
    const endpoint = pushEndpointUrl(payload?.endpoint);
    if (!endpoint) {
      throw Object.assign(new Error("A valid HTTPS push endpoint on a known push service is required"), { status: 400 });
    }

    const subscriptions = await readSubscriptions();
    const existing = subscriptions.find(item => item.endpoint === endpoint);
    const now = Date.now();
    if (existing) {
      existing.deviceId = current.id;
      existing.updatedAt = now;
    } else {
      subscriptions.push({
        id: randomUUID(),
        endpoint,
        deviceId: current.id,
        createdAt: now,
        updatedAt: now,
        visibleSessionId: null,
        visibleAt: 0
      });
    }
    await writeSubscriptions(subscriptions);
    return { ok: true };
  }

  async function unsubscribePush(req, payload) {
    await authenticate(req);
    const endpoint = pushEndpointUrl(payload?.endpoint) || String(payload?.endpoint || "").trim();
    const subscriptions = await readSubscriptions();
    const next = subscriptions.filter(item => item.endpoint !== endpoint);
    await writeSubscriptions(next);
    pendingNotifications.delete(endpoint);
    return { ok: true };
  }

  async function updateVisibility(req, payload) {
    const current = await authenticate(req);
    const endpoint = pushEndpointUrl(payload?.endpoint) || String(payload?.endpoint || "").trim();
    if (!endpoint) return { ok: true };
    const subscriptions = await readSubscriptions();
    const item = subscriptions.find(sub => sub.endpoint === endpoint && sub.deviceId === current.id);
    if (!item) return { ok: true };
    item.visibleSessionId = payload?.visible ? String(payload?.sessionId || "") : null;
    item.visibleAt = payload?.visible ? Date.now() : 0;
    item.updatedAt = Date.now();
    await writeSubscriptions(subscriptions);
    return { ok: true };
  }

  async function notifyAgentState(payload) {
    const sessionId = String(payload?.sessionId || "").slice(0, 200);
    const backend = payload?.backend === "codex" ? "codex" : "opencode";
    const state = String(payload?.state || "");
    if (!["completed", "waiting_for_approval", "waiting_for_input"].includes(state)) {
      return { sent: 0, skipped: true };
    }

    const dedupeKey = `${backend}:${sessionId}:${state}`;
    const last = recentNotifications.get(dedupeKey) || 0;
    if (Date.now() - last < NOTIFY_DEDUPE_MS) return { sent: 0, deduped: true };
    recentNotifications.set(dedupeKey, Date.now());
    if (recentNotifications.size > 1000) {
      const cutoff = Date.now() - Math.max(NOTIFY_DEDUPE_MS * 4, 120000);
      for (const [key, at] of recentNotifications) {
        if (at < cutoff) recentNotifications.delete(key);
      }
    }

    const body =
      state === "completed" ? "Agent completed" :
      state === "waiting_for_approval" ? "Approval needed" :
      "Input needed";
    const params = new URLSearchParams({ backend });
    if (sessionId) params.set("session", sessionId);
    const notification = {
      title: "DevMoter",
      body,
      url: `/?${params.toString()}`,
      createdAt: Date.now()
    };

    const subscriptions = await readSubscriptions();
    const vapid = await getVapid();
    const keep = [];
    let sent = 0;

    for (const subscription of subscriptions) {
      const sameVisibleSession =
        sessionId &&
        subscription.visibleSessionId === sessionId &&
        Date.now() - Number(subscription.visibleAt || 0) < VISIBLE_TTL_MS;
      if (sameVisibleSession) {
        keep.push(subscription);
        continue;
      }

      pendingNotifications.set(subscription.endpoint, notification);
      try {
        const response = await pushSender(subscription, vapid);
        if (response.status === 404 || response.status === 410) {
          pendingNotifications.delete(subscription.endpoint);
          continue;
        }
        if (response.ok || response.status === 201 || response.status === 202) sent += 1;
        keep.push(subscription);
      } catch {
        keep.push(subscription);
      }
    }

    if (keep.length !== subscriptions.length) await writeSubscriptions(keep);
    return { sent };
  }

  async function notifyPush(req, payload) {
    await authenticate(req);
    return notifyAgentState(payload);
  }

  async function takePendingPush(payload) {
    const endpoint = pushEndpointUrl(payload?.endpoint) || String(payload?.endpoint || "").trim();
    const pending = pendingNotifications.get(endpoint);
    if (!pending) return { notification: null };
    pendingNotifications.delete(endpoint);
    return { notification: pending };
  }

  async function diagnostics(req = null, { ownerRecovery = false } = {}) {
    const [node, git, npm, python, curl, opencode, codex, gh, tailscale, backends, projects, devices, current] = await Promise.all([
      commandStatus("node"),
      commandStatus("git"),
      commandStatus("npm"),
      commandStatus("python3"),
      commandStatus("curl"),
      commandStatus("opencode"),
      commandStatus("codex"),
      commandStatus("gh"),
      commandStatus("tailscale", ["version"]),
      Promise.resolve().then(getBackendHealth).catch(() => null),
      getProjects(),
      readDevices(),
      req ? authenticate(req).catch(() => null) : Promise.resolve(null)
    ]);

    const required = { node, git, npm, python, curl, opencode, codex };
    const missing = Object.entries(required).filter(([, value]) => !value.available).map(([name]) => name);
    const activeDeviceList = devices
      .filter(device => !device.revokedAt)
      .map(device => deviceSummary(device, current?.id || null));
    const activeDevices = activeDeviceList.length;
    const localBootstrap = req ? isLocalBootstrapRequest(req) : false;
    const generatedAt = new Date().toISOString();
    const build = safeBuildId(process.env.DEVMOTER_BUILD) || safeBuildId(process.env.GITHUB_SHA) || await readDistBuildId(distDir);

    return {
      generatedAt,
      app: {
        name: "DevMoter FAST",
        version,
        node: process.version,
        host,
        build
      },
      prerequisites: {
        required,
        optional: { gh, tailscale },
        ok: missing.length === 0,
        missing,
        message: missing.length ? `Install missing prerequisites: ${missing.join(", ")}` : "Required host prerequisites are available."
      },
      backends: backends || {},
      connections: ["opencode", "codex"].map(id => summarizeConnection(id, backends?.[id], generatedAt)),
      projects: {
        count: Array.isArray(projects) ? projects.length : 0,
        message: Array.isArray(projects) ? "Project registry readable." : "Project registry unavailable."
      },
      deviceSecurity: {
        trustedDevices: activeDevices,
        currentTrusted: Boolean(current),
        currentDeviceId: current?.id || null,
        localBootstrap,
        bootstrapAvailable: localBootstrap && activeDevices === 0,
        canIssuePairing: Boolean(current) || ownerRecovery,
        canRevokeDevices: Boolean(current) || ownerRecovery,
        devices: activeDeviceList,
        message: activeDevices ? "Trusted device sessions are configured." : "No trusted device session exists yet."
      },
      network: {
        localhostFirst: host === "127.0.0.1" || host === "localhost" || host === "::1",
        message: host === "127.0.0.1" || host === "localhost" || host === "::1"
          ? "Server is using a localhost-first bind."
          : "Server bind is not localhost; verify your private-network and authentication policy."
      },
      publicOrigin: diagnosePublicOrigin(req, publicOrigin, { trustedProxies }),
      notes: [
        "Diagnostics intentionally omit tokens, passwords, prompt contents, and repository file contents.",
        "No repository bootstrap scripts are run by this endpoint."
      ]
    };
  }

  return {
    authenticate,
    isDeviceActive,
    isLocalBootstrapRequest,
    bootstrapDevice,
    issueMobileLoginDevice: () => issueDevice("Paired mobile device"),
    listDevices,
    createPairing,
    claimPairing,
    revokeDevice,
    pushPublicKey,
    subscribePush,
    unsubscribePush,
    updateVisibility,
    notifyPush,
    notifyAgentState,
    takePendingPush,
    diagnostics
  };
}


export const systemFeatureInternals = { isLocalBootstrapRequest, requestHostname, deviceToken, DEVICE_COOKIE_NAME };
