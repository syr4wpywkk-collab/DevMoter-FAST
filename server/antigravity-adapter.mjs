// Antigravity CLI (`agy`) headless adapter.
//
// The adapter owns the small, verified v1 CLI surface DevMoter uses:
// `agy --print <prompt> --input-format text --output-format stream-json` plus
// model, conversation, mode/effort, workspace and cancellation flags. Every
// invocation is spawn(bin, argv) with shell:false; user text is never joined
// into a command line. `--dangerously-skip-permissions` is deliberately absent
// from the public options and rejected defensively if one is constructed here.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, open, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { inspectCli } from "./cli-launch.mjs";
import { integrationChildEnv } from "./integrations.mjs";
import { redactLogText, redactSecretsInText } from "./secret-redaction.mjs";

export const ANTIGRAVITY_MAX_RUN_MS = 30 * 60_000;
export const ANTIGRAVITY_PROMPT_LIMIT = 20_000;
export const ANTIGRAVITY_DEFAULT_CONCURRENCY = 2;
export const ANTIGRAVITY_SESSION_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const ANTIGRAVITY_INSTALL_URL = "https://antigravity.google.com";
export const ANTIGRAVITY_MIN_VERSION = "0.1.0";
const TEXT_LIMIT = 200_000;
const STDERR_LIMIT = 16 * 1024;
const OUTPUT_LIMIT = 32 * 1024;
const KILL_GRACE_MS = 3_000;
const HEARTBEAT_MS = 15_000;
const PROBE_TIMEOUT_MS = 5_000;
const LOCAL_SESSION_LIMIT = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTH_FAILURE = /unauthori[sz]ed|\b401\b|\b403\b|credential|not authenticated|authentication required|log(?:ged)? ?in|sign(?:ed)? ?in|oauth|token (?:is )?(?:invalid|expired)|permission to access|access token/i;
const AUTH_EXPIRED = /(?:token|session|credential|oauth|auth(?:entication)?|login|sign[- ]?in)\s+(?:has\s+|is\s+)?expired|expired\s+(?:token|session|credential|oauth|auth(?:entication)?|login)|refresh token (?:is )?(?:invalid|expired)|re-?authenticate/i;
const PERMISSION_FAILURE = /permission denied|tool permission|permissions? (?:were )?denied|not permitted|approval (?:was )?denied/i;
const CONTROL = /[\u0000-\u001f\u007f]/;
export const ANTIGRAVITY_MODES = Object.freeze(["accept-edits", "auto", "plan"]);
export const ANTIGRAVITY_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const MODES = new Set(ANTIGRAVITY_MODES);
const EFFORTS = new Set(ANTIGRAVITY_EFFORTS);
const APPROVAL_POLICIES = new Set(["default", "require-approval", "manual", "read-only"]);
const OWN_GROUP = process.platform !== "win32";

function modePolicyConflict(mode, approvalPolicy) {
  if (!mode || !approvalPolicy || approvalPolicy === "default") return null;
  if (approvalPolicy === "read-only" && (mode === "auto" || mode === "accept-edits")) {
    return `Antigravity mode '${mode}' conflicts with read-only approval policy`;
  }
  if ((approvalPolicy === "require-approval" || approvalPolicy === "manual") && mode === "auto") {
    return `Antigravity mode 'auto' conflicts with '${approvalPolicy}' approval policy`;
  }
  return null;
}

export function listAntigravityExecutionOptions({ approvalPolicy = null } = {}) {
  const policy = cleanChoice(approvalPolicy, APPROVAL_POLICIES, "approval_policy");
  return {
    modes: ANTIGRAVITY_MODES.map(value => {
      const reason = modePolicyConflict(value, policy);
      return reason ? { value, enabled: false, reason } : { value, enabled: true };
    }),
    efforts: ANTIGRAVITY_EFFORTS.map(value => ({ value, enabled: true }))
  };
}

export class AntigravityError extends Error {
  constructor(message, status = 400, code = "invalid") {
    super(message);
    this.name = "AntigravityError";
    this.status = status;
    this.code = code;
  }
}

export function isAntigravityRunId(value) {
  return typeof value === "string" && UUID.test(value);
}

export function isAntigravityConversationId(value) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 160 &&
    !value.startsWith("-") &&
    !CONTROL.test(value) &&
    !/\s/.test(value);
}

function cleanModel(value) {
  if (value === undefined || value === null || value === "") return null;
  const model = String(value).trim();
  if (!model || model.length > 200 || model.startsWith("-") || CONTROL.test(model)) {
    throw new AntigravityError("Antigravity model is invalid", 400, "invalid_model");
  }
  return model;
}

function cleanChoice(value, allowed, label) {
  if (value === undefined || value === null || value === "") return null;
  const choice = String(value).trim();
  if (!allowed.has(choice)) throw new AntigravityError(`Antigravity ${label} is invalid`, 400, `invalid_${label}`);
  return choice;
}

function cleanConversationId(value) {
  if (value === undefined || value === null || value === "") return null;
  const id = String(value).trim();
  if (!isAntigravityConversationId(id)) {
    throw new AntigravityError("Antigravity conversation id is invalid", 400, "invalid_conversation");
  }
  return id;
}

/** Build the argv array for one headless turn. The prompt remains one argv entry. */
export function antigravityArgs(prompt, {
  conversationId = null,
  model = null,
  cwd = null,
  mode = null,
  effort = null,
  sandbox = false,
  approvalPolicy = null
} = {}) {
  const text = String(prompt || "").trim();
  if (!text) throw new AntigravityError("Antigravity prompt is empty", 400, "empty_prompt");
  if (text.length > ANTIGRAVITY_PROMPT_LIMIT) throw new AntigravityError("Antigravity prompt is too long", 400, "prompt_too_long");
  const args = [
    "--input-format", "text",
    "--output-format", "stream-json",
    "--print-timeout", "0"
  ];
  const resume = cleanConversationId(conversationId);
  if (resume) args.push("--conversation", resume);
  const selectedModel = cleanModel(model);
  if (selectedModel) args.push("--model", selectedModel);
  const selectedMode = cleanChoice(mode, MODES, "mode");
  const policy = cleanChoice(approvalPolicy, APPROVAL_POLICIES, "approval_policy");
  const conflict = modePolicyConflict(selectedMode, policy);
  if (conflict) throw new AntigravityError(conflict, 403, "mode_policy_conflict");
  if (selectedMode) args.push("--mode", selectedMode);
  const selectedEffort = cleanChoice(effort, EFFORTS, "effort");
  if (selectedEffort) args.push("--effort", selectedEffort);
  if (sandbox === true) args.push("--sandbox");
  if (cwd) args.push("--add-dir", String(cwd));
  args.push("--print", text);
  if (args.includes("--dangerously-skip-permissions")) {
    throw new AntigravityError("Antigravity permission bypass is not allowed", 403, "permission_bypass_blocked");
  }
  return args;
}

function pushText(parser, events, fragment) {
  if (!fragment || parser.text.length >= TEXT_LIMIT) return;
  const piece = String(fragment).slice(0, TEXT_LIMIT - parser.text.length);
  parser.text += piece;
  events.push({ type: "delta", text: piece });
}

/** Parse agy's canonical stream-json events, with tolerant handling of schema additions. */
export function createAntigravityStreamParser() {
  const parser = {
    text: "",
    sessionId: null,
    result: null,
    sawTools: new Set()
  };

  function session(id, events) {
    if (!parser.sessionId && isAntigravityConversationId(String(id || ""))) {
      parser.sessionId = String(id);
      events.push({ type: "session", sessionId: parser.sessionId });
    }
  }

  function push(line) {
    const events = [];
    let message;
    try {
      message = JSON.parse(String(line || "").trim());
    } catch {
      return events;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) return events;

    if (message.event === "init") {
      session(message.conversation_id || message.conversationId || message.init?.conversation_id, events);
      return events;
    }

    if (message.event === "step_update" && message.step_update && typeof message.step_update === "object") {
      const update = message.step_update;
      session(update.conversation_id || update.conversationId, events);
      if (update.step_type === "agent_response" && typeof update.text_delta === "string") {
        pushText(parser, events, update.text_delta);
      }
      if (update.step_type === "tool" || update.step_type === "subagent") {
        const key = `${update.step_type}:${update.step_index}`;
        const name = String(update.tool_name || update.tool_info?.name || update.tool_info?.tool_name || update.step_type || "tool").slice(0, 80);
        if (!parser.sawTools.has(key) && name) {
          parser.sawTools.add(key);
          events.push({ type: "tool", name });
        }
      }
      return events;
    }

    if (message.event === "result" && message.result && typeof message.result === "object") {
      const result = message.result;
      session(result.conversation_id || result.conversationId || message.conversation_id, events);
      const status = String(result.status || "").toUpperCase();
      parser.result = {
        status,
        isError: status === "ERROR" || Boolean(result.error),
        text: typeof result.response === "string" ? result.response : String(result.error || ""),
        error: typeof result.error === "string" ? result.error : "",
        usage: result.usage && typeof result.usage === "object" ? result.usage : null
      };
      return events;
    }

    // Ignore non-canonical/unsupported stream shapes rather than falling back
    // to undocumented formats.
    return events;
  }

  function finish() {
    const finalText = parser.text || (parser.result && !parser.result.isError ? parser.result.text.slice(0, TEXT_LIMIT) : "");
    return { text: finalText, sessionId: parser.sessionId, result: parser.result };
  }

  return { push, finish };
}

export function classifyAntigravityFailure(detail) {
  const message = String(detail || "").replace(/\s+/g, " ").trim();
  if (PERMISSION_FAILURE.test(message)) {
    return new AntigravityError(`Antigravity permission was denied: ${message.slice(0, 360)}`, 403, "permission_denied");
  }
  if (AUTH_EXPIRED.test(message)) {
    return new AntigravityError("Antigravity CLI session has expired. Open agy and sign in again.", 401, "auth_expired");
  }
  if (AUTH_FAILURE.test(message)) {
    return new AntigravityError("Antigravity CLI is not authenticated. Open agy once and complete sign-in.", 401, "auth");
  }
  return new AntigravityError(message ? `Antigravity CLI error: ${message.slice(0, 400)}` : "Antigravity CLI failed", 502, "failed");
}

export function antigravityChildEnv(baseEnv = process.env) {
  return { ...integrationChildEnv("antigravity", baseEnv), NO_COLOR: "1", TERM: baseEnv?.TERM || "dumb" };
}

export function antigravitySecretsFromEnv(baseEnv = process.env) {
  return [baseEnv?.GEMINI_API_KEY, baseEnv?.GOOGLE_API_KEY].filter(value => typeof value === "string" && value.length >= 8);
}

function signalPid(pid, sig) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try {
    if (OWN_GROUP) process.kill(-pid, sig);
    else process.kill(pid, sig);
  } catch {
    try { process.kill(pid, sig); } catch { /* already gone */ }
  }
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalRun(child, sig) {
  signalPid(child.pid, sig);
  if (!child.pid) {
    try { child.kill(sig); } catch { /* already gone */ }
  }
}

function killTree(child, killGraceMs = KILL_GRACE_MS) {
  if (child.exitCode !== null || child.signalCode !== null) return () => {};
  signalRun(child, "SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signalRun(child, "SIGKILL");
  }, killGraceMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Run one prompt and emit parser events as NDJSON lines arrive. */
export function runAntigravityPrompt({
  prompt,
  conversationId = null,
  model = null,
  cwd,
  mode = null,
  effort = null,
  sandbox = false,
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  onEvent = () => {},
  onSpawn = () => {},
  signal,
  maxRunMs = ANTIGRAVITY_MAX_RUN_MS,
  killGraceMs = KILL_GRACE_MS,
  env = antigravityChildEnv(),
  spawnImpl = spawn
}) {
  const args = antigravityArgs(prompt, { conversationId, model, cwd, mode, effort, sandbox });
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) return rejectPromise(new AntigravityError("Antigravity run cancelled", 499, "cancelled"));
    const parser = createAntigravityStreamParser();
    let stderr = "";
    let stopped = null;
    let settled = false;
    let clearKillTimer = () => {};
    let rl = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearKillTimer();
      rl?.close();
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };

    let child;
    try {
      child = spawnImpl(bin, args, {
        cwd,
        env,
        shell: false,
        detached: OWN_GROUP,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch {
      return rejectPromise(new AntigravityError("Antigravity CLI could not be started", 502, "failed"));
    }
    try { onSpawn(child); } catch { /* observer errors must not break spawn */ }
    const stop = reason => {
      if (stopped) return;
      stopped = reason;
      clearKillTimer = killTree(child, killGraceMs);
    };
    const onAbort = () => stop("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => stop("timeout"), maxRunMs);
    timer.unref?.();

    if (!child.stdout || !child.stderr) {
      stop("failed");
      return settle(rejectPromise, new AntigravityError("Antigravity CLI output is unavailable", 502, "failed"));
    }
    rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", line => {
      for (const event of parser.push(line)) {
        try { onEvent(event); } catch { /* listener errors must not kill the CLI run */ }
      }
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < STDERR_LIMIT) stderr += String(chunk).slice(0, STDERR_LIMIT - stderr.length);
    });
    child.on("error", error => {
      if (error?.code === "ENOENT") settle(rejectPromise, new AntigravityError("Antigravity CLI (agy) is not installed", 404, "not_installed"));
      else if (error?.code === "EACCES" || error?.code === "EPERM") settle(rejectPromise, new AntigravityError("Antigravity CLI (agy) is not executable", 503, "not_executable"));
      else settle(rejectPromise, new AntigravityError("Antigravity CLI could not be started", 502, "failed"));
    });
    child.on("close", (code, signalCode) => {
      if (stopped === "cancelled") return settle(rejectPromise, new AntigravityError("Antigravity run cancelled", 499, "cancelled"));
      if (stopped === "timeout") return settle(rejectPromise, new AntigravityError("Antigravity CLI timed out", 504, "timeout"));
      const outcome = parser.finish();
      if (outcome.result?.isError) {
        return settle(rejectPromise, classifyAntigravityFailure(outcome.result.error || outcome.result.text || stderr));
      }
      if (outcome.result?.status === "SUCCESS") {
        return settle(resolvePromise, { text: outcome.text, conversationId: outcome.sessionId, result: outcome.result });
      }
      if (code !== 0) {
        const detail = stderr || outcome.result?.text || (signalCode ? `terminated by signal ${signalCode}` : "");
        return settle(rejectPromise, classifyAntigravityFailure(detail));
      }
      settle(rejectPromise, new AntigravityError("Antigravity CLI response could not be read", 502, "failed"));
    });
  });
}

function compactProbeOutput(value, limit = OUTPUT_LIMIT) {
  return String(value || "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .slice(0, limit);
}

function commandProbe(bin, args, { cwd, env = antigravityChildEnv(), timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(bin, args, { cwd, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return resolve({ ok: false, code: null, stdout: "", stderr: "", error });
    }
    child.stdout?.on("data", chunk => { if (stdout.length < OUTPUT_LIMIT) stdout += String(chunk).slice(0, OUTPUT_LIMIT - stdout.length); });
    child.stderr?.on("data", chunk => { if (stderr.length < OUTPUT_LIMIT) stderr += String(chunk).slice(0, OUTPUT_LIMIT - stderr.length); });
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish({ ok: false, code: null, stdout, stderr, error: new Error("probe timed out") });
    }, timeoutMs);
    timer.unref?.();
    child.once("error", error => finish({ ok: false, code: null, stdout, stderr, error }));
    child.once("close", code => finish({ ok: code === 0, code, stdout: compactProbeOutput(stdout), stderr: compactProbeOutput(stderr), error: null }));
  });
}

const SEMVER_RE = /(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/;

/** Extract a major.minor.patch triple from `agy --version` output, or null. */
export function parseAntigravityVersion(raw) {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text) return null;
  const match = text.match(SEMVER_RE);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`
  };
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** Classify a detected CLI version against the minimum supported version. */
export function evaluateAntigravityVersion(version, minVersion = ANTIGRAVITY_MIN_VERSION) {
  const parsed = parseAntigravityVersion(version);
  const minimum = parseAntigravityVersion(minVersion) || { major: 0, minor: 1, patch: 0, raw: ANTIGRAVITY_MIN_VERSION };
  const noCaps = { streamJson: false, models: false, usage: false, conversations: false, plugins: false };
  if (!parsed) {
    return {
      status: "unknown_version",
      supported: false,
      version: typeof version === "string" && version.trim() ? version.trim() : null,
      minVersion: minimum.raw,
      capabilities: noCaps
    };
  }
  const supported = compareSemver(parsed, minimum) >= 0;
  return {
    status: supported ? "supported" : "unsupported_version",
    supported,
    version: parsed.raw,
    minVersion: minimum.raw,
    capabilities: supported
      ? { streamJson: true, models: true, usage: true, conversations: true, plugins: true }
      : noCaps
  };
}

/** Presence, version and conservative authentication state for the status header. */
export async function inspectAntigravity({
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  probe = commandProbe,
  minVersion = ANTIGRAVITY_MIN_VERSION
} = {}) {
  const cli = await inspectCli(bin, { env });
  if (cli.code) {
    return {
      installed: false,
      status: "not_installed",
      supported: false,
      version: null,
      minVersion,
      capabilities: { streamJson: false, models: false, usage: false, conversations: false, plugins: false },
      auth: { state: "unknown" },
      code: cli.code,
      message: `Antigravity CLI (agy) is not available. Install it from ${ANTIGRAVITY_INSTALL_URL} and sign in with agy.`,
      guidance: `Install Antigravity CLI from ${ANTIGRAVITY_INSTALL_URL}, then run agy once to sign in.`
    };
  }

  const versionCheck = evaluateAntigravityVersion(cli.version, minVersion);
  if (versionCheck.status === "unsupported_version") {
    return {
      installed: true,
      status: versionCheck.status,
      supported: false,
      version: cli.version,
      minVersion: versionCheck.minVersion,
      capabilities: versionCheck.capabilities,
      auth: { state: "unknown" },
      code: "unsupported_version",
      resolvedPath: cli.resolvedPath,
      message: `Antigravity CLI version ${versionCheck.version} is older than the minimum supported version ${versionCheck.minVersion}.`,
      guidance: `Update Antigravity CLI from ${ANTIGRAVITY_INSTALL_URL} to version ${versionCheck.minVersion} or newer, then refresh.`
    };
  }

  const childEnv = antigravityChildEnv(env);
  const probes = await Promise.all([
    probe(cli.resolvedPath, ["models"], { env: childEnv }),
    probe(cli.resolvedPath, ["usage"], { env: childEnv })
  ]);
  const probeOutputs = probes.map(result => `${result.stdout}\n${stderrText(result)}\n${result.error?.message || ""}`);
  const authExpired = probeOutputs.some(text => AUTH_EXPIRED.test(text));
  const authFailure = probeOutputs.some(text => AUTH_FAILURE.test(text));
  // Both lightweight probes must succeed before DevMoter claims the account is
  // authenticated; a partial or ambiguous result stays unknown.
  const state = probes.every(result => result.ok)
    ? "authenticated"
    : authExpired
      ? "expired"
      : authFailure
        ? "unauthenticated"
        : "unknown";
  const detail = state === "unknown"
    ? compactProbeOutput(probes.map(result => `${result.stdout}\n${result.stderr}`).join("\n"), 500)
    : "";
  return {
    installed: true,
    status: versionCheck.status,
    supported: versionCheck.supported,
    version: cli.version,
    minVersion: versionCheck.minVersion,
    capabilities: versionCheck.capabilities,
    auth: { state, ...(detail && state === "unknown" ? { detail: redactLogText(detail, antigravitySecretsFromEnv(env)) } : {}) },
    code: null,
    resolvedPath: cli.resolvedPath,
    message: state === "expired"
      ? "Antigravity CLI session has expired. Run agy and sign in again."
      : state === "unauthenticated"
        ? "Antigravity CLI is installed but not authenticated. Run agy and complete sign-in."
        : state === "unknown"
          ? "Antigravity CLI authentication could not be determined."
          : null,
    guidance: state === "authenticated"
      ? null
      : state === "expired"
        ? "Run agy in a terminal to refresh your Google sign-in via the official CLI, then refresh this screen."
        : "Run agy in a terminal and complete the Google sign-in flow, then refresh this screen."
  };
}

function stderrText(result) {
  return String(result?.stderr || "");
}

function objectRows(payload, keys = ["models", "data", "items", "conversations", "sessions"]) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  return null;
}

function modelFromRow(row) {
  if (typeof row === "string") return row.trim() || null;
  if (!row || typeof row !== "object") return null;
  const value = row.id ?? row.model ?? row.modelId ?? row.slug ?? row.name;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function pushModel(models, id, label = "") {
  const clean = typeof id === "string" ? id.trim() : "";
  if (!clean || clean.startsWith("-") || CONTROL.test(clean) || clean.length > 200) return;
  if (/^(model|name|id|available|default)$/i.test(clean)) return;
  if (models.some(item => item.id === clean)) return;
  models.push({ id: clean, label: String(label || clean).trim().slice(0, 240) });
}

/** Parse `agy models` whether the installed version prints JSON, NDJSON or a text table. */
export function parseAntigravityModels(output) {
  const text = compactProbeOutput(output, 256 * 1024).trim();
  if (!text) return [];
  const models = [];
  try {
    const rows = objectRows(JSON.parse(text));
    if (rows) {
      for (const row of rows) {
        const id = modelFromRow(row);
        if (id) pushModel(models, id, typeof row === "object" ? row.label || row.name || row.title || id : id);
      }
      return models;
    }
  } catch {
    // Try NDJSON and table forms below.
  }

  let parsedNdjson = false;
  for (const line of text.split(/\r?\n/)) {
    try {
      const row = JSON.parse(line);
      const id = modelFromRow(row) || (Array.isArray(objectRows(row)) ? null : null);
      if (id) {
        pushModel(models, id, row.label || row.name || id);
        parsedNdjson = true;
      }
    } catch {
      // Not every line is JSON in older text output.
    }
  }
  if (parsedNdjson) return models;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-+|\s]+$/.test(line) || /^(available models|models?)\b/i.test(line)) continue;
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    const source = bullet ? bullet[1] : line;
    const cells = source.split(/\s{2,}|\|/).map(cell => cell.trim()).filter(Boolean);
    if (!cells.length) continue;
    const candidate = cells.find(cell => /^[A-Za-z0-9][A-Za-z0-9._/:+-]*-[A-Za-z0-9._/:+-]+$/.test(cell)) || cells[cells.length - 1];
    const label = cells.filter(cell => cell !== candidate).join(" ") || source;
    if (!/^[-+|\s]+$/.test(candidate)) pushModel(models, candidate, label);
  }
  return models.slice(0, 100);
}

export async function listAntigravityModels({
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  probe = commandProbe
} = {}) {
  const health = await inspectCli(bin, { env });
  if (health.code) throw new AntigravityError("Antigravity CLI (agy) is not installed", 404, "not_installed");
  const result = await probe(health.resolvedPath, ["models"], { env: antigravityChildEnv(env) });
  if (!result.ok) throw classifyAntigravityFailure(`${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`);
  return parseAntigravityModels(result.stdout);
}

/** Validate a requested model id against a dynamically fetched model list. */
export function validateAntigravityModelSelection(model, availableModels) {
  const selected = cleanModel(model);
  if (!selected) return null;
  const list = Array.isArray(availableModels) ? availableModels : [];
  if (list.length === 0) {
    throw new AntigravityError("No Antigravity models are currently available", 503, "no_models_available");
  }
  const allowedIds = new Set(
    list
      .map(item => (typeof item === "string" ? item.trim() : typeof item?.id === "string" ? item.id.trim() : ""))
      .filter(Boolean)
  );
  if (!allowedIds.has(selected)) {
    throw new AntigravityError(`Antigravity model "${selected}" is not supported`, 400, "unsupported_model");
  }
  return selected;
}

/** Fetch available models from the CLI and verify the requested selection. */
export async function resolveAntigravityModelSelection(model, {
  listModels = null,
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  probe = commandProbe
} = {}) {
  const selected = cleanModel(model);
  if (!selected) return null;
  let available;
  try {
    available = typeof listModels === "function"
      ? await listModels()
      : await listAntigravityModels({ bin, env, probe });
  } catch (error) {
    if (error instanceof AntigravityError) throw error;
    throw new AntigravityError("Failed to fetch Antigravity models", 502, "model_list_failed");
  }
  return validateAntigravityModelSelection(selected, available);
}

const UNSUPPORTED_COMMAND = /unknown (?:command|subcommand)|unrecognized (?:command|subcommand|option)|invalid (?:command|subcommand)|no such command/i;

function agentFromRow(row) {
  if (typeof row === "string") return row.trim() || null;
  if (!row || typeof row !== "object") return null;
  const value = row.id ?? row.agent ?? row.agentId ?? row.slug ?? row.name;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function pushAgent(agents, id, label = "") {
  const clean = typeof id === "string" ? id.trim() : "";
  if (!clean || clean.startsWith("-") || CONTROL.test(clean) || clean.length > 200) return;
  if (/^(agent|name|id|available|default)$/i.test(clean)) return;
  if (agents.some(item => item.id === clean)) return;
  agents.push({ id: clean, label: String(label || clean).trim().slice(0, 240) });
}

/** Parse `agy agents` whether the installed version prints JSON, NDJSON or a text table. */
export function parseAntigravityAgents(output) {
  const text = compactProbeOutput(output, 256 * 1024).trim();
  if (!text) return [];
  const agents = [];
  try {
    const rows = objectRows(JSON.parse(text), ["agents", "data", "items"]);
    if (rows) {
      for (const row of rows) {
        const id = agentFromRow(row);
        if (id) pushAgent(agents, id, typeof row === "object" ? row.label || row.name || row.title || id : id);
      }
      return agents;
    }
  } catch {
    // Try NDJSON and table forms below.
  }

  let parsedNdjson = false;
  for (const line of text.split(/\r?\n/)) {
    try {
      const row = JSON.parse(line);
      const id = agentFromRow(row);
      if (id) {
        pushAgent(agents, id, row.label || row.name || id);
        parsedNdjson = true;
      }
    } catch {
      // Not every line is JSON in older text output.
    }
  }
  if (parsedNdjson) return agents;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-+|\s]+$/.test(line) || /^(available agents|agents?)\b/i.test(line)) continue;
    const bullet = line.match(/^[-*•]\s+(.+)$/);
    const source = bullet ? bullet[1] : line;
    const cells = source.split(/\s{2,}|\|/).map(cell => cell.trim()).filter(Boolean);
    if (!cells.length) continue;
    const candidate = cells[0];
    const label = cells.slice(1).join(" ") || candidate;
    if (!/^[-+|\s]+$/.test(candidate)) pushAgent(agents, candidate, label);
  }
  return agents.slice(0, 100);
}

/**
 * Capability-gated agent discovery for `agy`.
 * Returns `{ supported: false, agents: [], reason: "unsupported" }` when the
 * installed CLI does not expose an `agents` subcommand.
 */
export async function listAntigravityAgents({
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  probe = commandProbe
} = {}) {
  const health = await inspectCli(bin, { env });
  if (health.code) throw new AntigravityError("Antigravity CLI (agy) is not installed", 404, "not_installed");
  const result = await probe(health.resolvedPath, ["agents"], { env: antigravityChildEnv(env) });
  if (!result.ok) {
    const detail = `${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`;
    if (AUTH_FAILURE.test(detail) || PERMISSION_FAILURE.test(detail)) {
      throw classifyAntigravityFailure(detail);
    }
    if (UNSUPPORTED_COMMAND.test(detail)) {
      return { supported: false, agents: [], reason: "unsupported" };
    }
    throw classifyAntigravityFailure(detail);
  }
  return { supported: true, agents: parseAntigravityAgents(result.stdout), reason: null };
}

function conversationFromRow(row) {
  if (!row || typeof row !== "object") return null;
  const id = row.conversation_id ?? row.conversationId ?? row.id ?? row.session_id ?? row.sessionId;
  if (!isAntigravityConversationId(String(id || ""))) return null;
  return {
    id: String(id),
    title: String(row.title || row.name || row.summary || row.preview || "Antigravity conversation").slice(0, 160),
    updatedAt: Date.parse(row.updated_at || row.updatedAt || row.created_at || row.createdAt || "") || 0,
    cwd: typeof row.cwd === "string" ? row.cwd.slice(0, 400) : null
  };
}

/** Return null when the CLI's conversation list is not machine-parseable. */
export function parseAntigravityConversations(output) {
  const text = compactProbeOutput(output, 256 * 1024).trim();
  if (!text) return [];
  const rows = [];
  try {
    const parsed = objectRows(JSON.parse(text));
    if (parsed) rows.push(...parsed);
  } catch {
    let ndjson = false;
    for (const line of text.split(/\r?\n/)) {
      try {
        rows.push(JSON.parse(line));
        ndjson = true;
      } catch {
        if (ndjson) return null;
      }
    }
    if (!ndjson) {
      const tableRows = [];
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^[-+|\s]+$/.test(line) || /^(conversation|id)\b/i.test(line)) continue;
        const match = line.match(/^([A-Za-z0-9][A-Za-z0-9._:-]{7,159})(?:\s{2,}|\s+\|\s+)(.*)$/);
        if (!match) return null;
        tableRows.push({ conversation_id: match[1], title: match[2] || "Antigravity conversation" });
      }
      rows.push(...tableRows);
    }
  }
  const conversations = rows.map(conversationFromRow).filter(Boolean);
  const unique = [];
  for (const item of conversations) {
    if (!unique.some(existing => existing.id === item.id)) unique.push(item);
  }
  return unique.slice(0, LOCAL_SESSION_LIMIT);
}

function cleanOwnerId(value) {
  if (value === undefined || value === null || value === "") return null;
  const id = String(value).trim();
  if (!id || id.length > 160 || CONTROL.test(id)) return null;
  return id;
}

function cleanStoredConversation(value) {
  if (!value || !isAntigravityConversationId(String(value.id || ""))) return null;
  const cwd = typeof value.cwd === "string" ? value.cwd.slice(0, 400) : null;
  const owner = normalizeAntigravityActor(value.owner);
  const workspace = typeof value.workspace === "string" && value.workspace.trim()
    ? value.workspace.trim().slice(0, 400)
    : cwd;
  const osSessionId = cleanOwnerId(value.osSessionId);
  const ownerId = cleanOwnerId(value.ownerId);
  return {
    id: String(value.id),
    title: String(value.title || "Antigravity conversation").slice(0, 160),
    updatedAt: Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
    cwd,
    owner,
    workspace,
    ...(ownerId ? { ownerId } : {}),
    ...(osSessionId ? { osSessionId } : {})
  };
}

/** Normalize an actor/owner identifier for session ownership checks. */
export function normalizeAntigravityActor(actor) {
  if (actor === undefined || actor === null) return null;
  const raw = typeof actor === "object"
    ? (actor.id ?? actor.userId ?? actor.owner ?? actor.name ?? "")
    : actor;
  const value = String(raw || "").trim();
  if (!value || value.length > 160 || CONTROL.test(value)) return null;
  return value;
}

function assertConversationOwner(entry, ownerId) {
  const actor = cleanOwnerId(ownerId);
  if (entry?.ownerId && actor !== entry.ownerId) {
    throw new AntigravityError("Antigravity conversation access denied", 403, "forbidden");
  }
}

/** Local metadata store mapping official agy conversation IDs to OS history with retention, deletion, and owner checks. */
export function createAntigravitySessionStore(filePath, {
  retentionMs = ANTIGRAVITY_SESSION_RETENTION_MS,
  now = Date.now
} = {}) {
  const ttl = Number.isFinite(retentionMs) && retentionMs > 0 ? retentionMs : ANTIGRAVITY_SESSION_RETENTION_MS;

  function isExpired(entry, at) {
    return entry.updatedAt > 0 && at - entry.updatedAt > ttl;
  }
  async function readAll() {
    if (!filePath) return [];
    try {
      const parsed = JSON.parse(await readFile(filePath, "utf8"));
      const rows = Array.isArray(parsed?.conversations) ? parsed.conversations : [];
      return rows.map(cleanStoredConversation).filter(Boolean).slice(0, LOCAL_SESSION_LIMIT);
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      return [];
    }
  }

  async function writeAll(rows) {
    if (!filePath) return;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const temporary = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, conversations: rows.slice(0, LOCAL_SESSION_LIMIT) }, null, 2), { mode: 0o600 });
    await rename(temporary, filePath);
  }

  async function readFresh() {
    const at = now();
    const rows = await readAll();
    const active = rows.filter(row => !isExpired(row, at));
    if (active.length !== rows.length) await writeAll(active);
    return active;
  }

  async function findById(id) {
    const cleanId = cleanConversationId(id);
    if (!cleanId) return null;
    const rows = await readFresh();
    return rows.find(row => row.id === cleanId) || null;
  }

  async function assertOwner(id, actor, { allowMissing = false } = {}) {
    const entry = await findById(id);
    if (!entry) {
      if (allowMissing) return null;
      throw new AntigravityError("Antigravity session not found", 404, "session_not_found");
    }
    const requester = normalizeAntigravityActor(actor);
    if (entry.owner && (!requester || entry.owner !== requester)) {
      throw new AntigravityError("Antigravity session belongs to another owner", 403, "forbidden_owner");
    }
    return entry;
  }

  return {
    async list({ owner = null, ownerId = null, workspace = null } = {}) {
      const normalizedOwner = normalizeAntigravityActor(owner);
      const actor = cleanOwnerId(ownerId);
      const ws = typeof workspace === "string" && workspace.trim() ? workspace.trim() : null;
      const rows = (await readFresh()).sort((a, b) => b.updatedAt - a.updatedAt);
      return rows.filter(row => {
        if (normalizedOwner && row.owner !== normalizedOwner) return false;
        if (actor && row.ownerId && row.ownerId !== actor) return false;
        if (ws && row.workspace !== ws && row.cwd !== ws) return false;
        return true;
      });
    },
    async get(id, { ownerId = null } = {}) {
      const entry = await findById(id);
      if (!entry) return null;
      assertConversationOwner(entry, ownerId);
      return entry;
    },
    assertOwner,
    async remember(entry) {
      const clean = cleanStoredConversation(entry);
      if (!clean) return;
      const rows = await readFresh();
      const existing = rows.find(row => row.id === clean.id);
      if (existing) {
        if (existing.owner && clean.owner && existing.owner !== clean.owner) {
          throw new AntigravityError("Antigravity session belongs to another owner", 403, "forbidden_owner");
        }
        assertConversationOwner(existing, clean.ownerId);
        // Never silently overwrite an existing owner via remember().
        if (!clean.owner && existing.owner) clean.owner = existing.owner;
        if (!clean.ownerId && existing.ownerId) clean.ownerId = existing.ownerId;
        if (!clean.osSessionId && existing.osSessionId) clean.osSessionId = existing.osSessionId;
      }
      const next = [clean, ...rows.filter(row => row.id !== clean.id)].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LOCAL_SESSION_LIMIT);
      await writeAll(next);
    },
    async remove(id, actor) {
      await assertOwner(id, actor);
      const rows = await readFresh();
      const next = rows.filter(row => row.id !== String(id));
      await writeAll(next);
      return true;
    },
    async delete(id, { ownerId = null } = {}) {
      const cleanId = cleanConversationId(id);
      if (!cleanId) return false;
      const rows = await readFresh();
      const existing = rows.find(row => row.id === cleanId);
      if (!existing) return false;
      assertConversationOwner(existing, ownerId);
      await writeAll(rows.filter(row => row.id !== cleanId));
      return true;
    },
    async transferOwnership(id, { fromActor = null, toOwner = null, approved = false } = {}) {
      if (approved !== true) {
        throw new AntigravityError("Explicit approval is required to transfer session ownership", 403, "ownership_transfer_approval_required");
      }
      const nextOwner = normalizeAntigravityActor(toOwner);
      if (!nextOwner) {
        throw new AntigravityError("Target session owner is invalid", 400, "invalid_owner");
      }
      const current = await assertOwner(id, fromActor);
      const updated = { ...current, owner: nextOwner, updatedAt: Date.now() };
      const rows = await readFresh();
      const next = [updated, ...rows.filter(row => row.id !== updated.id)].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, LOCAL_SESSION_LIMIT);
      await writeAll(next);
      return updated;
    },
    async prune() {
      const at = now();
      const rows = await readAll();
      const active = rows.filter(row => !isExpired(row, at));
      const removed = rows.length - active.length;
      if (removed > 0) await writeAll(active);
      return removed;
    }
  };
}

export async function listAntigravityConversations({
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  store = createAntigravitySessionStore(null),
  probe = commandProbe,
  owner = null,
  workspace = null
} = {}) {
  const ownerId = normalizeAntigravityActor(owner);
  const ws = typeof workspace === "string" && workspace.trim() ? workspace.trim() : null;
  const health = await inspectCli(bin, { env });
  if (!health.code) {
    const result = await probe(health.resolvedPath, ["conversations", "list"], { env: antigravityChildEnv(env) });
    if (result.ok) {
      const parsed = parseAntigravityConversations(result.stdout);
      if (parsed !== null) {
        if (!ownerId && !ws) return parsed;
        const owned = await store.list({ owner: ownerId, workspace: ws });
        const ownedIds = new Set(owned.map(item => item.id));
        return parsed.filter(item => ownedIds.has(item.id));
      }
    }
  }
  return store.list({ owner: ownerId, workspace: ws });
}


function pluginFromRow(row) {
  if (!row || typeof row !== "object") return null;
  const name = row.name ?? row.id ?? row.plugin ?? row.slug;
  if (typeof name !== "string" || !name.trim() || name.startsWith("-") || CONTROL.test(name)) return null;
  const entry = { name: name.trim().slice(0, 160) };
  if (typeof row.version === "string" && row.version.trim()) entry.version = row.version.trim().slice(0, 80);
  if (typeof row.enabled === "boolean") entry.enabled = row.enabled;
  return entry;
}

/** Parse plugin output only when it is explicitly structured; text tables stay raw. */
export function parseAntigravityPlugins(output) {
  const text = compactProbeOutput(output, 256 * 1024).trim();
  if (!text) return [];
  const rows = [];
  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : objectRows(parsed, ["plugins", "data", "items"]);
    if (!list) return null;
    rows.push(...list);
  } catch {
    const lines = text.split(/\r?\n/).filter(line => line.trim());
    if (!lines.length) return null;
    for (const line of lines) {
      try {
        rows.push(JSON.parse(line));
      } catch {
        return null;
      }
    }
  }
  const entries = rows.map(pluginFromRow).filter(Boolean);
  return entries.length === rows.length ? entries.slice(0, LOCAL_SESSION_LIMIT) : null;
}

/** List installed plugins with fixed argv. Unparseable output is returned verbatim for display. */
export async function listAntigravityPlugins({
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  probe = commandProbe
} = {}) {
  const health = await inspectCli(bin, { env });
  if (health.code) throw new AntigravityError("Antigravity CLI (agy) is not installed", 404, "not_installed");
  const result = await probe(health.resolvedPath, ["plugin", "list"], { env: antigravityChildEnv(env) });
  if (!result.ok) throw classifyAntigravityFailure(`${result.stdout}\n${result.stderr}\n${result.error?.message || ""}`);
  const raw = compactProbeOutput(result.stdout, 256 * 1024).trim();
  return { raw, entries: parseAntigravityPlugins(raw) };
}

function insideRoot(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function canonicalRoots(workspaceRoots) {
  const roots = [];
  for (const root of Array.isArray(workspaceRoots) ? workspaceRoots : []) {
    try {
      const actual = await realpath(resolve(String(root)));
      if ((await stat(actual)).isDirectory()) roots.push(actual);
    } catch {
      // Missing registered roots cannot authorize execution.
    }
  }
  return roots;
}

/** Verify that projectId belongs to an explicit allowlist when configured. */
export function assertAntigravityProjectAllowed(projectId, allowedProjectIds) {
  if (allowedProjectIds == null) return null;
  const id = String(projectId || "").trim();
  const allowed = new Set(Array.isArray(allowedProjectIds) ? allowedProjectIds.map(item => String(item || "").trim()).filter(Boolean) : []);
  if (!id || !allowed.has(id)) {
    throw new AntigravityError("Antigravity project is outside the allowed workspace scope", 403, "project_not_allowed");
  }
  return id;
}

/** Canonicalize cwd and prove that it is inside one registered workspace root. */
export async function validateWorkspaceCwd(input, workspaceRoots) {
  const raw = String(input || "").trim();
  if (!raw || raw.includes("\0")) throw new AntigravityError("Antigravity working directory is required", 400, "invalid_cwd");
  if (!isAbsolute(raw)) throw new AntigravityError("Antigravity working directory must be absolute", 400, "invalid_cwd");
  const target = await realpath(resolve(raw));
  const info = await stat(target);
  if (!info.isDirectory()) throw new AntigravityError("Antigravity working directory is not a directory", 400, "invalid_cwd");
  const roots = await canonicalRoots(workspaceRoots);
  if (!roots.some(root => insideRoot(root, target))) {
    throw new AntigravityError("Antigravity working directory must stay inside a registered workspace", 403, "outside_workspace");
  }
  return target;
}

/** Canonicalize a file or directory path and prove it stays inside a registered workspace root. */
export async function validateWorkspacePath(input, workspaceRoots, { allowMissing = false } = {}) {
  const raw = String(input || "").trim();
  if (!raw || raw.includes("\0")) throw new AntigravityError("Antigravity path is invalid", 400, "invalid_path");
  if (!isAbsolute(raw)) throw new AntigravityError("Antigravity path must be absolute", 400, "invalid_path");
  const candidate = resolve(raw);
  let target;
  try {
    target = await realpath(candidate);
  } catch (error) {
    if (!allowMissing || error?.code !== "ENOENT") {
      throw new AntigravityError("Antigravity path does not exist or cannot be resolved", 400, "invalid_path");
    }
    let ancestor = dirname(candidate);
    const tail = [candidate.slice(ancestor.length).replace(/^[/\\]+/, "")];
    while (true) {
      try {
        const realAncestor = await realpath(ancestor);
        target = resolve(realAncestor, ...tail);
        break;
      } catch (err) {
        if (err?.code !== "ENOENT" || ancestor === dirname(ancestor)) {
          throw new AntigravityError("Antigravity path does not exist or cannot be resolved", 400, "invalid_path");
        }
        const parent = dirname(ancestor);
        tail.unshift(ancestor.slice(parent.length).replace(/^[/\\]+/, ""));
        ancestor = parent;
      }
    }
  }
  const roots = await canonicalRoots(workspaceRoots);
  if (!roots.some(root => insideRoot(root, target))) {
    throw new AntigravityError("Antigravity path must stay inside a registered workspace", 403, "outside_workspace");
  }
  return target;
}

/** Append-only audit metadata. Prompts and model output are never written. */
export function createAntigravityAudit({ filePath, now = Date.now, onError = () => {} } = {}) {
  let chain = Promise.resolve();
  const allowed = new Set(["event", "runId", "conversationId", "owner", "workspace", "cwd", "model", "mode", "effort", "sandbox", "promptHash", "promptLength", "ok", "code"]);
  function record(entry = {}) {
    const line = { at: now() };
    for (const [key, value] of Object.entries(entry)) {
      if (!allowed.has(key) || value === undefined || value === null) continue;
      line[key] = typeof value === "string" ? redactLogText(value).slice(0, 240) : value;
    }
    if (!filePath) return Promise.resolve();
    chain = chain.catch(() => {}).then(async () => {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      const handle = await open(filePath, "a", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.appendFile(JSON.stringify(line) + "\n");
      } finally {
        await handle.close();
      }
    }).catch(error => onError(error));
    return chain;
  }
  return { record, flush: () => chain };
}

function promptHash(prompt) {
  return createHash("sha256").update(String(prompt || ""), "utf8").digest("hex").slice(0, 16);
}

/** One active turn per conversation, global concurrency cap, and orphan cleanup. */
export function createAntigravityRunRegistry({ maxConcurrent = ANTIGRAVITY_DEFAULT_CONCURRENCY } = {}) {
  const limit = Math.max(1, Math.min(16, Math.floor(Number(maxConcurrent) || ANTIGRAVITY_DEFAULT_CONCURRENCY)));
  const runs = new Map();
  const trackedPids = new Set();

  function reapOrphans({ graceMs = KILL_GRACE_MS } = {}) {
    let signalled = 0;
    for (const pid of [...trackedPids]) {
      if (!isPidAlive(pid)) {
        trackedPids.delete(pid);
        continue;
      }
      signalPid(pid, "SIGTERM");
      signalled += 1;
      const timer = setTimeout(() => {
        if (isPidAlive(pid)) signalPid(pid, "SIGKILL");
        trackedPids.delete(pid);
      }, graceMs);
      timer.unref?.();
    }
    return signalled;
  }

  return {
    begin(runId, conversationId, controller, { owner = null, workspace = null } = {}) {
      if (runs.has(runId)) throw new AntigravityError("This Antigravity run is already active", 409, "busy");
      if (conversationId && [...runs.values()].some(run => run.conversationId === conversationId)) {
        throw new AntigravityError("This Antigravity conversation is already running", 409, "busy");
      }
      if (runs.size >= limit) throw new AntigravityError("Too many Antigravity runs are active", 429, "concurrency_limit");
      let resolveDone;
      const done = new Promise(resolve => { resolveDone = resolve; });
      runs.set(runId, {
        conversationId,
        controller,
        pid: null,
        owner: normalizeAntigravityActor(owner),
        workspace: typeof workspace === "string" && workspace.trim() ? workspace.trim().slice(0, 400) : null,
        state: "running",
        startedAt: Date.now(),
        done,
        resolveDone
      });
    },
    trackProcess(runId, child) {
      const pid = child?.pid;
      if (!pid || !Number.isInteger(pid) || pid <= 0) return;
      trackedPids.add(pid);
      const run = runs.get(runId);
      if (run) run.pid = pid;
      child.once?.("close", () => { trackedPids.delete(pid); });
      child.once?.("error", () => { trackedPids.delete(pid); });
    },
    get(runId) {
      const run = runs.get(runId);
      if (!run) return null;
      return { runId, conversationId: run.conversationId, state: run.state, startedAt: run.startedAt };
    },
    cancel(runId, { owner = null } = {}) {
      const run = runs.get(runId);
      if (!run) return false;
      const requester = normalizeAntigravityActor(owner);
      if (run.owner && (!requester || run.owner !== requester)) {
        throw new AntigravityError("Antigravity run belongs to another owner", 403, "forbidden_owner");
      }
      run.state = "stopping";
      run.controller.abort();
      return true;
    },
    cancelAll() {
      const count = runs.size;
      for (const run of runs.values()) {
        run.state = "stopping";
        run.controller.abort();
      }
      reapOrphans();
      return count;
    },
    reapOrphans,
    async cancelAndWait(runId) {
      const run = runs.get(runId);
      if (!run) return false;
      run.state = "stopping";
      run.controller.abort();
      await run.done;
      return true;
    },
    end(runId) {
      const run = runs.get(runId);
      if (!run) return;
      runs.delete(runId);
      run.resolveDone();
    },
    get activePids() { return [...trackedPids]; },
    get size() { return runs.size; },
    get limit() { return limit; }
  };
}

export function publicAntigravityError(error) {
  if (error instanceof AntigravityError) return { status: error.status, error: error.message, code: error.code };
  return { status: 500, error: "Antigravity CLI operation failed", code: "failed" };
}

/**
 * POST body: { projectId, prompt, runId, conversationId?, model?, mode?, effort?, sandbox? }.
 * Once validation succeeds the response is NDJSON: start/session/delta/tool/ping
 * and a terminal done or error event.
 */
export async function handleAntigravityChatRequest({
  res,
  payload,
  cwd,
  registry,
  actor = null,
  redact: baseRedact = value => value,
  run = runAntigravityPrompt,
  listModels = null,
  audit = null,
  sessionStore = null,
  ownerId = null,
  heartbeatMs = HEARTBEAT_MS,
  bin,
  env
}) {
  const owner = normalizeAntigravityActor(actor);
  const runId = String(payload?.runId || "");
  if (!isAntigravityRunId(runId)) throw new AntigravityError("Antigravity run id is invalid", 400, "invalid_run_id");
  const conversationId = payload?.conversationId ? cleanConversationId(payload.conversationId) : null;
  const validatedModel = listModels && payload?.model
    ? await resolveAntigravityModelSelection(payload.model, { listModels, bin, env })
    : payload?.model;
  const actorOwnerId = cleanOwnerId(ownerId ?? payload?.ownerId);
  const osSessionId = cleanOwnerId(payload?.osSessionId);
  if (conversationId && sessionStore?.assertOwner) {
    await sessionStore.assertOwner(conversationId, owner, { allowMissing: true });
  }
  if (conversationId && sessionStore?.get) {
    await sessionStore.get(conversationId, { ownerId: actorOwnerId });
  }
  antigravityArgs(payload?.prompt, {
    conversationId,
    model: validatedModel,
    cwd,
    mode: payload?.mode,
    effort: payload?.effort,
    sandbox: payload?.sandbox === true,
    approvalPolicy: payload?.approvalPolicy ?? null
  });
  const controller = new AbortController();
  registry.begin(runId, conversationId, controller, { owner, workspace: cwd });
  const secrets = antigravitySecretsFromEnv(env || process.env);
  const redact = value => redactSecretsInText(baseRedact(value), secrets);
  const write = event => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`${JSON.stringify(event, (_key, value) => (typeof value === "string" ? redact(value) : value))}\n`);
  };
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  let heartbeat = null;
  const auditBase = {
    runId,
    conversationId,
    owner,
    workspace: cwd,
    cwd,
    model: payload?.model || null,
    mode: payload?.mode || null,
    effort: payload?.effort || null,
    sandbox: payload?.sandbox === true,
    promptHash: promptHash(payload?.prompt),
    promptLength: String(payload?.prompt || "").length
  };
  try {
    res.on("close", onClose);
    res.writeHead(200, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no"
    });
    write({ type: "start", runId });
    heartbeat = setInterval(() => write({ type: "ping" }), heartbeatMs);
    heartbeat.unref?.();
    await audit?.record?.({ event: "run.start", ...auditBase }).catch?.(() => {});
    const reply = await run({
      prompt: payload.prompt,
      conversationId,
      model: payload?.model || null,
      mode: payload?.mode || null,
      effort: payload?.effort || null,
      sandbox: payload?.sandbox === true,
      cwd,
      bin,
      env,
      signal: controller.signal,
      onEvent: write,
      onSpawn: child => registry.trackProcess?.(runId, child)
    });
    if (reply.conversationId && sessionStore) {
      await sessionStore.remember({
        id: reply.conversationId,
        title: "Antigravity conversation",
        updatedAt: Date.now(),
        cwd,
        owner,
        workspace: cwd,
        ...(actorOwnerId ? { ownerId: actorOwnerId } : {}),
        ...(osSessionId ? { osSessionId } : {})
      }).catch(() => {});
    }
    write({ type: "done", text: reply.text, conversationId: reply.conversationId });
    await audit?.record?.({ event: "run.finish", ...auditBase, conversationId: reply.conversationId || conversationId, ok: true }).catch?.(() => {});
  } catch (error) {
    const safe = publicAntigravityError(error);
    write({ type: "error", error: safe.error, code: safe.code });
    await audit?.record?.({ event: safe.code === "cancelled" ? "run.cancel" : "run.error", ...auditBase, ok: false, code: safe.code }).catch?.(() => {});
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    registry.end(runId);
    res.off?.("close", onClose);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}

/** Cohesive adapter object used by server.mjs; primitives above remain directly testable. */
export function createAntigravityAdapter({
  bin = process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  env = process.env,
  workspaceRoots = async () => [],
  allowedProjectIds = null,
  requireApproval = false,
  sessionFile = null,
  auditFile = null,
  maxConcurrentRuns = Number(env?.ANTIGRAVITY_MAX_CONCURRENCY || ANTIGRAVITY_DEFAULT_CONCURRENCY),
  redact = value => value,
  onAuditError = error => console.error("Antigravity audit write failed", redactLogText(error?.message || String(error)))
} = {}) {
  const registry = createAntigravityRunRegistry({ maxConcurrent: maxConcurrentRuns });
  const sessionStore = createAntigravitySessionStore(sessionFile);
  const audit = createAntigravityAudit({ filePath: auditFile, onError: onAuditError });
  const readRoots = typeof workspaceRoots === "function" ? workspaceRoots : async () => workspaceRoots;
  const childEnv = antigravityChildEnv(env);
  const secrets = antigravitySecretsFromEnv(env);
  const redactAll = value => redactSecretsInText(redact(value), secrets);

  return {
    bin,
    registry,
    sessionStore,
    audit,
    shutdown: () => registry.cancelAll(),
    health: options => inspectAntigravity({ bin, env, ...(options || {}) }),
    models: options => listAntigravityModels({ bin, env, ...(options || {}) }),
    validateModel: (model, options) => resolveAntigravityModelSelection(model, {
      listModels: () => listAntigravityModels({ bin, env, ...(options || {}) })
    }),
    agents: options => listAntigravityAgents({ bin, env, ...(options || {}) }),
    conversations: options => listAntigravityConversations({ bin, env, store: sessionStore, ...(options || {}) }),
    plugins: options => listAntigravityPlugins({ bin, env, ...(options || {}) }),
    async resolveCwd(input) {
      return validateWorkspaceCwd(input, await readRoots());
    },
    async resolvePath(input, options) {
      return validateWorkspacePath(input, await readRoots(), options);
    },
    handleChat({ res, payload, cwd, actor = null, approved = false }) {
      if (allowedProjectIds != null) {
        assertAntigravityProjectAllowed(payload?.projectId, allowedProjectIds);
      }
      if (requireApproval && approved !== true) {
        throw new AntigravityError("Explicit approval is required for Antigravity workspace access", 403, "approval_required");
      }
      return handleAntigravityChatRequest({
        res,
        payload,
        cwd,
        actor,
        registry,
        redact: redactAll,
        audit,
        sessionStore,
        bin,
        env: childEnv
      });
    }
  };
}
