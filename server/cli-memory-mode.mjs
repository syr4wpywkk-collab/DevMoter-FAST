import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const DEFAULT_CLI_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const MIN_CLI_IDLE_TIMEOUT_MS = 10_000;
export const MAX_CLI_IDLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const TRUE_VALUES = new Set(["1", "true", "on", "yes", "on-demand", "ondemand", "low-memory"]);
const FALSE_VALUES = new Set(["0", "false", "off", "no", "always-on", "alwayson"]);

export function parseLowMemoryFlag(value) {
  if (typeof value === "boolean") return value;
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return null;
  if (TRUE_VALUES.has(normalized)) return true;
  if (FALSE_VALUES.has(normalized)) return false;
  return null;
}

export function parseIdleTimeoutMs(
  value,
  fallback = DEFAULT_CLI_IDLE_TIMEOUT_MS,
  { min = MIN_CLI_IDLE_TIMEOUT_MS, max = MAX_CLI_IDLE_TIMEOUT_MS } = {}
) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export function readEnvCliMemoryConfig(env = process.env) {
  const flag = parseLowMemoryFlag(env?.DEVMOTER_CLI_LOW_MEMORY);
  const enabled = flag === true;
  const source = flag !== null ? "env" : "default";

  let idleTimeoutMs = DEFAULT_CLI_IDLE_TIMEOUT_MS;
  if (env?.DEVMOTER_CLI_IDLE_TIMEOUT_MS !== undefined && String(env.DEVMOTER_CLI_IDLE_TIMEOUT_MS).trim() !== "") {
    idleTimeoutMs = parseIdleTimeoutMs(env.DEVMOTER_CLI_IDLE_TIMEOUT_MS, DEFAULT_CLI_IDLE_TIMEOUT_MS);
  } else if (env?.DEVMOTER_CLI_IDLE_SECONDS !== undefined && String(env.DEVMOTER_CLI_IDLE_SECONDS).trim() !== "") {
    const seconds = Number(env.DEVMOTER_CLI_IDLE_SECONDS);
    if (Number.isFinite(seconds) && seconds > 0) {
      idleTimeoutMs = parseIdleTimeoutMs(seconds * 1000, DEFAULT_CLI_IDLE_TIMEOUT_MS);
    }
  }

  return { enabled, idleTimeoutMs, source };
}

/**
 * Read resident set size (bytes) for a running child PID on Linux via /proc.
 * Returns null on other platforms or when the process is no longer present.
 */
export async function readProcessRssBytes(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 0) return null;
  if (process.platform !== "linux") return null;
  try {
    const text = await readFile(`/proc/${numericPid}/status`, "utf8");
    const match = text.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    if (!match) return null;
    const kb = Number(match[1]);
    return Number.isFinite(kb) ? kb * 1024 : null;
  } catch {
    return null;
  }
}

export function createCliMemoryModeController({
  filePath = null,
  env = process.env,
  rssReader = readProcessRssBytes,
  minIdleTimeoutMs = MIN_CLI_IDLE_TIMEOUT_MS,
  maxIdleTimeoutMs = MAX_CLI_IDLE_TIMEOUT_MS
} = {}) {
  const initial = readEnvCliMemoryConfig(env);
  let state = {
    enabled: initial.enabled,
    idleTimeoutMs: initial.idleTimeoutMs,
    source: initial.source
  };
  const backends = new Map();

  function applyToBackend(backend) {
    if (typeof backend?.configureLowMemory === "function") {
      backend.configureLowMemory({
        enabled: state.enabled,
        idleTimeoutMs: state.idleTimeoutMs
      });
    }
  }

  function applyAll() {
    for (const backend of backends.values()) {
      applyToBackend(backend);
    }
  }

  async function load() {
    if (!filePath) return getConfig();
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const envExplicitEnabled = parseLowMemoryFlag(env.DEVMOTER_CLI_LOW_MEMORY) !== null;
        const envExplicitIdle = env.DEVMOTER_CLI_IDLE_TIMEOUT_MS !== undefined
          && String(env.DEVMOTER_CLI_IDLE_TIMEOUT_MS).trim() !== "";
        const flag = parseLowMemoryFlag(parsed.enabled ?? parsed.mode);
        if (flag !== null && !envExplicitEnabled) {
          state.enabled = flag;
          state.source = "persisted";
        }
        if (parsed.idleTimeoutMs !== undefined && !envExplicitIdle) {
          state.idleTimeoutMs = parseIdleTimeoutMs(parsed.idleTimeoutMs, state.idleTimeoutMs, {
            min: minIdleTimeoutMs,
            max: maxIdleTimeoutMs
          });
        }
        applyAll();
      }
    } catch (error) {
      if (error?.code !== "ENOENT") {
        // Ignore malformed persisted state and fall back to env/default.
      }
    }
    return getConfig();
  }

  async function persist(targetState = state) {
    if (!filePath) return;
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
    const body = `${JSON.stringify({
      enabled: targetState.enabled,
      idleTimeoutMs: targetState.idleTimeoutMs,
      updatedAt: Date.now()
    }, null, 2)}\n`;
    try {
      await writeFile(tmpPath, body, { mode: 0o600, encoding: "utf8" });
      await rename(tmpPath, filePath);
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }

  function registerBackend(id, backend) {
    const key = String(id || "").trim();
    if (!key || !backend) return;
    backends.set(key, backend);
    applyToBackend(backend);
  }

  function getConfig() {
    return {
      enabled: state.enabled,
      mode: state.enabled ? "on-demand" : "always-on",
      idleTimeoutMs: state.idleTimeoutMs,
      source: state.source
    };
  }

  let updateQueue = Promise.resolve();

  function enqueueUpdate(task) {
    const run = updateQueue.then(task, task);
    updateQueue = run.catch(() => {});
    return run;
  }

  async function update(input = {}) {
    return enqueueUpdate(async () => {
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw Object.assign(new Error("CLI mode payload must be an object"), { status: 400 });
      }

      let nextEnabled = state.enabled;
      if ("enabled" in input || "mode" in input) {
        const parsedFlag = parseLowMemoryFlag("enabled" in input ? input.enabled : input.mode);
        if (parsedFlag === null) {
          throw Object.assign(new Error("Invalid CLI low-memory mode value"), { status: 400 });
        }
        nextEnabled = parsedFlag;
      }

      let nextIdleTimeoutMs = state.idleTimeoutMs;
      if ("idleTimeoutMs" in input && input.idleTimeoutMs !== null && input.idleTimeoutMs !== undefined) {
        const numeric = Number(input.idleTimeoutMs);
        if (!Number.isFinite(numeric) || numeric < minIdleTimeoutMs || numeric > maxIdleTimeoutMs) {
          throw Object.assign(
            new Error(`idleTimeoutMs must be between ${minIdleTimeoutMs} and ${maxIdleTimeoutMs}`),
            { status: 400 }
          );
        }
        nextIdleTimeoutMs = Math.floor(numeric);
      }

      const nextState = {
        enabled: nextEnabled,
        idleTimeoutMs: nextIdleTimeoutMs,
        source: filePath ? "persisted" : "runtime"
      };

      await persist(nextState);
      state = nextState;
      applyAll();
      return status();
    });
  }

  async function sleep({ backend: targetId = null, force = false } = {}) {
    const slept = [];
    const busy = [];
    const skipped = [];

    const targets = targetId
      ? [[String(targetId), backends.get(String(targetId))]]
      : [...backends.entries()];

    if (targetId && !backends.has(String(targetId))) {
      throw Object.assign(new Error(`Unknown CLI backend: ${targetId}`), { status: 400 });
    }

    for (const [id, backend] of targets) {
      if (typeof backend?.sleepIfIdle !== "function") {
        skipped.push(id);
        continue;
      }
      const result = await backend.sleepIfIdle({ force: Boolean(force) });
      if (result?.slept) slept.push(id);
      else if (result?.reason === "busy") busy.push(id);
      else skipped.push(id);
    }

    return {
      slept,
      busy,
      skipped,
      status: await status()
    };
  }

  async function status() {
    const processes = {};
    let totalRssBytes = 0;
    let runningCount = 0;
    let sleepingCount = 0;

    for (const [id, backend] of backends.entries()) {
      const raw = typeof backend?.runtimeState === "function"
        ? backend.runtimeState()
        : { state: "unknown", pid: null };
      const rssBytes = raw.pid ? await rssReader(raw.pid) : null;
      if (typeof rssBytes === "number" && Number.isFinite(rssBytes)) {
        totalRssBytes += rssBytes;
      }
      if (raw.state === "running" || raw.state === "external") runningCount += 1;
      if (raw.state === "sleeping") sleepingCount += 1;
      processes[id] = {
        ...raw,
        rssBytes
      };
    }

    return {
      ...getConfig(),
      runningCount,
      sleepingCount,
      totalRssBytes,
      processes
    };
  }

  function shutdown() {
    for (const backend of backends.values()) {
      try {
        if (typeof backend?.close === "function") backend.close();
        else if (typeof backend?.stop === "function") backend.stop({ reason: "shutdown" });
      } catch {
        // Ignore shutdown errors.
      }
    }
  }

  return {
    load,
    registerBackend,
    getConfig,
    isEnabled: () => state.enabled,
    update,
    sleep,
    status,
    shutdown
  };
}
