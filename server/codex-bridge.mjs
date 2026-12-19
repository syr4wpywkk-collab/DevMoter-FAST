import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { assertCliReady, cliLaunchErrorFromSpawn, launchCode } from "./cli-launch.mjs";
import { DEFAULT_CLI_IDLE_TIMEOUT_MS } from "./cli-memory-mode.mjs";
import { errorMessage } from "./error-message.mjs";

const CLI_CHECK_CACHE_TTL_MS = 60_000;
const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
const JSON_RPC_METHOD_NOT_FOUND = -32601;

function normalizeApprovalTimeoutMs(value, fallback = DEFAULT_APPROVAL_TIMEOUT_MS) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(10, Math.floor(numeric));
}

export const DEFAULT_MAX_STDIN_QUEUE_MESSAGES = 128;
export const DEFAULT_MAX_STDIN_QUEUE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_STDIN_DRAIN_TIMEOUT_MS = 10_000;

function normalizePositiveInt(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.floor(num);
}

function ignoreStreamError() {}

function createBackpressureError(message, code = "CODEX_STDIN_BACKPRESSURE") {
  const error = new Error(message);
  error.code = code;
  return error;
}

export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

function normalizeMaxFrameBytes(value) {
  const parsed = Number(value);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.floor(parsed);
  }
  return DEFAULT_MAX_FRAME_BYTES;
}

function attachBoundedLineReader(stream, { maxBytes, onLine, onOversized }) {
  let chunks = [];
  let bufferedBytes = 0;
  let discarding = false;
  let pendingCr = false;
  let closed = false;

  const pushSegment = segment => {
    if (closed || segment.length === 0) return;
    if (discarding) return;
    if (bufferedBytes + segment.length > maxBytes) {
      const bytes = bufferedBytes + segment.length;
      discarding = true;
      pendingCr = false;
      chunks = [];
      bufferedBytes = 0;
      onOversized({ bytes, maxBytes });
      return;
    }
    chunks.push(Buffer.from(segment));
    bufferedBytes += segment.length;
  };

  const flushPendingCr = () => {
    if (!pendingCr) return;
    pendingCr = false;
    pushSegment(Buffer.from([0x0d]));
  };

  const flushLine = () => {
    if (closed) return;
    pendingCr = false;
    if (discarding) {
      discarding = false;
      return;
    }
    if (bufferedBytes === 0) return;
    const line = chunks.length === 1
      ? chunks[0].toString("utf8")
      : Buffer.concat(chunks, bufferedBytes).toString("utf8");
    chunks = [];
    bufferedBytes = 0;
    onLine(line);
  };

  const onData = rawChunk => {
    if (closed || rawChunk == null) return;
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), "utf8");
    let offset = 0;
    while (offset < chunk.length && !closed) {
      const nl = chunk.indexOf(0x0a, offset);
      if (nl === -1) {
        flushPendingCr();
        const endsWithCr = !discarding && chunk[chunk.length - 1] === 0x0d;
        const end = endsWithCr ? chunk.length - 1 : chunk.length;
        if (end > offset) {
          pushSegment(chunk.subarray(offset, end));
        }
        if (endsWithCr && !discarding) {
          pendingCr = true;
        }
        break;
      }
      if (nl > offset) {
        flushPendingCr();
      }
      const end = nl > offset && chunk[nl - 1] === 0x0d ? nl - 1 : nl;
      if (end > offset) {
        pushSegment(chunk.subarray(offset, end));
      }
      flushLine();
      offset = nl + 1;
    }
  };

  const onEnd = () => {
    if (closed) return;
    flushPendingCr();
    flushLine();
  };

  const onStreamError = () => {
    // Handled via process lifecycle; keep stdout errors from crashing the host.
  };

  stream.on("data", onData);
  stream.on("end", onEnd);
  stream.on("error", onStreamError);

  return {
    close() {
      if (closed) return;
      closed = true;
      chunks = [];
      bufferedBytes = 0;
      discarding = false;
      pendingCr = false;
      stream.off?.("data", onData);
      stream.off?.("end", onEnd);
      stream.off?.("error", onStreamError);
    }
  };
}
const TURN_END_NOTIFICATIONS = new Set([
  "turn/completed",
  "turn/failed",
  "turn/cancelled",
  "turn/interrupted"
]);

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval"
]);

const APPROVAL_DECISIONS = new Set([
  "accept",
  "acceptForSession",
  "decline",
  "cancel"
]);

const CODEX_ALLOWED_ENV_KEYS = new Set([
  // Core operational shell, locale, and runtime paths
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",

  // Network proxy and custom CA trust
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CODEX_CA_CERTIFICATE",

  // XDG base directories
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",

  // Codex / OpenAI authentication and configuration
  "CODEX_HOME",
  "CODEX_API_KEY",
  "CODEX_OSS_BASE_URL",
  "CODEX_OSS_PORT",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "OPENAI_PROJECT_ID"
]);

const CODEX_ALLOWED_LC_KEY =
  /^LC_(?:ALL|COLLATE|CTYPE|MESSAGES|MONETARY|NUMERIC|TIME|ADDRESS|IDENTIFICATION|MEASUREMENT|NAME|PAPER|TELEPHONE)$/;

/**
 * Build a minimal environment for `codex app-server` from an explicit allowlist
 * of operational and Codex/OpenAI auth variables so unrelated parent secrets
 * are never inherited by the CLI process.
 */
export function codexChildEnv(baseEnv = process.env) {
  const source = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const env = {};

  for (const [key, value] of Object.entries(source)) {
    if (!CODEX_ALLOWED_ENV_KEYS.has(key) && !CODEX_ALLOWED_LC_KEY.test(key)) continue;
    if (typeof value !== "string" || value.includes("\0")) continue;
    env[key] = value;
  }

  return env;
}

export class CodexBridge extends EventEmitter {
  #terminatingChildren = new WeakMap();
  #detachChild = null;
  #startEpoch = 0;

  constructor({
    bin = process.env.CODEX_BIN || "codex",
    cwd = process.env.CODEX_CWD || process.cwd(),
    baseEnv = null,
    spawnImpl = spawn,
    prepareCli = assertCliReady,
    onDemand = false,
    idleTimeoutMs = DEFAULT_CLI_IDLE_TIMEOUT_MS,
    approvalTimeoutMs = process.env.CODEX_APPROVAL_TIMEOUT_MS ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    initTimeoutMs = 10_000,
    killGraceMs = 3_000,
    maxStdinQueueMessages = process.env.CODEX_MAX_STDIN_QUEUE_MESSAGES,
    maxStdinQueueBytes = process.env.CODEX_MAX_STDIN_QUEUE_BYTES,
    stdinDrainTimeoutMs = process.env.CODEX_STDIN_DRAIN_TIMEOUT_MS,
    maxFrameBytes = process.env.CODEX_MAX_FRAME_BYTES,
    now = () => Date.now()
  } = {}) {
    super();
    this.bin = bin;
    this.cwd = cwd;
    this.baseEnv = baseEnv && typeof baseEnv === "object" && !Array.isArray(baseEnv) ? baseEnv : null;
    this.child = null;
    this.stdinState = null;
    this.stdoutReader = null;
    this.ready = false;
    this.starting = null;
    this.nextId = 1;
    this.pending = new Map();
    this.serverRequests = new Map();
    this.serverRequestTimers = new Map();
    this.activeTurns = new Set();
    this.loadedThreads = new Set();
    this.lastError = null;
    this.launchCode = null;
    this.serverInfo = null;
    this.spawnImpl = spawnImpl;
    this.prepareCli = prepareCli;
    this.onDemand = Boolean(onDemand);
    this.idleTimeoutMs = Math.max(50, Number(idleTimeoutMs) || DEFAULT_CLI_IDLE_TIMEOUT_MS);
    this.approvalTimeoutMs = normalizeApprovalTimeoutMs(approvalTimeoutMs);
    this.initTimeoutMs = Math.max(10, Number(initTimeoutMs) || 10_000);
    this.killGraceMs = Math.max(100, Number(killGraceMs) || 3_000);
    this.maxStdinQueueMessages = normalizePositiveInt(
      maxStdinQueueMessages,
      DEFAULT_MAX_STDIN_QUEUE_MESSAGES
    );
    this.maxStdinQueueBytes = normalizePositiveInt(
      maxStdinQueueBytes,
      DEFAULT_MAX_STDIN_QUEUE_BYTES
    );
    this.stdinDrainTimeoutMs = normalizePositiveInt(
      stdinDrainTimeoutMs,
      DEFAULT_STDIN_DRAIN_TIMEOUT_MS
    );
    this.maxFrameBytes = normalizeMaxFrameBytes(maxFrameBytes);
    this.now = now;
    this.lastActivityAt = null;
    this.idleTimer = null;
    this.cliCheckCache = { at: 0, ok: false, error: null, code: null };
  }

  configureLowMemory({ enabled, idleTimeoutMs } = {}) {
    if (typeof enabled === "boolean") {
      this.onDemand = enabled;
    }
    if (idleTimeoutMs !== undefined && Number.isFinite(Number(idleTimeoutMs)) && Number(idleTimeoutMs) > 0) {
      this.idleTimeoutMs = Math.floor(Number(idleTimeoutMs));
    }
    if (this.onDemand) {
      if (this.child && !this.child.killed) {
        this.#scheduleIdleTimer();
      }
    } else {
      this.#clearIdleTimer();
    }
  }

  async start() {
    if (this.ready && this.child && !this.child.killed) {
      this.#touchActivity();
      return this.serverInfo;
    }
    if (this.starting) return this.starting;

    const startPromise = this.#spawnAndInitialize();
    this.starting = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.starting === startPromise) {
        this.starting = null;
      }
    }
  }

  async #spawnAndInitialize() {
    const epoch = this.#startEpoch;
    this.ready = false;
    this.lastError = null;
    this.launchCode = null;

    const ready = await this.prepareCli(this.bin);
    if (epoch !== this.#startEpoch) {
      throw new Error("codex app-server stopped during startup");
    }
    this.cliCheckCache = { at: this.now(), ok: true, error: null, code: null };
    const child = this.spawnImpl(ready.resolvedPath, ["app-server", "--listen", "stdio://"], {
      cwd: this.cwd,
      env: codexChildEnv(this.baseEnv ?? process.env),
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child = child;
    this.#attachStdin(child);
    child.stderr?.resume?.();

    const stdoutReader = attachBoundedLineReader(child.stdout, {
      maxBytes: this.maxFrameBytes,
      onLine: line => this.#handleLine(line),
      onOversized: info => this.#handleOversizedFrame(info)
    });
    this.stdoutReader = stdoutReader;

    let childExited = false;
    let childSpawnFailed = false;

    const cleanupChildResources = () => {
      stdoutReader.close();
      if (this.stdoutReader === stdoutReader) this.stdoutReader = null;
      child.off?.("error", onError);
      child.removeListener?.("error", onError);
      child.off?.("exit", onExit);
      child.removeListener?.("exit", onExit);
      if (this.#detachChild === cleanupChildResources) this.#detachChild = null;
    };

    const onError = spawnError => {
      childSpawnFailed = true;
      if (this.child !== child) return;
      const error = cliLaunchErrorFromSpawn(this.bin, spawnError) || spawnError;
      this.#clearIdleTimer();
      this.#closeStdin(error);
      this.child = null;
      cleanupChildResources();
      this.ready = false;
      this.serverInfo = null;
      this.launchCode = launchCode(error);
      this.lastError = errorMessage(error);
      this.activeTurns.clear();
      this.loadedThreads.clear();
      this.#rejectAll(error);
      this.#clearServerRequests();
      this.emit("offline", { error: this.lastError, code: this.launchCode });
    };

    const onExit = (code, signal) => {
      childExited = true;
      if (this.child !== child) return;
      const error = new Error(
        `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`
      );
      this.#clearIdleTimer();
      this.#closeStdin(error);
      this.child = null;
      cleanupChildResources();
      this.ready = false;
      this.serverInfo = null;
      this.lastError = error.message;
      this.activeTurns.clear();
      this.loadedThreads.clear();
      this.#rejectAll(error);
      this.#clearServerRequests();
      this.emit("offline", { error: this.lastError });
    };

    this.#detachChild = cleanupChildResources;
    child.once("error", onError);
    child.once("exit", onExit);

    let init;
    try {
      init = await this.request(
        "initialize",
        {
          clientInfo: {
            name: "devmoter_fast",
            title: "DevMoter FAST",
            version: "0.2.0"
          },
          capabilities: {
            experimentalApi: true
          }
        },
        { skipStart: true, timeoutMs: this.initTimeoutMs }
      );

      if (this.child !== child || epoch !== this.#startEpoch) {
        throw new Error("codex app-server stopped during initialization");
      }

      await this.notify("initialized");

      if (this.child !== child || epoch !== this.#startEpoch) {
        throw new Error("codex app-server stopped during initialization");
      }
    } catch (error) {
      this.#clearIdleTimer();
      this.#closeStdin(error);
      cleanupChildResources();
      if (this.child === child) {
        this.child = null;
        this.ready = false;
        this.serverInfo = null;
        this.launchCode = launchCode(error);
        this.lastError = errorMessage(error);
        this.activeTurns.clear();
        this.loadedThreads.clear();
        this.#clearServerRequests();
        this.#rejectAll(error);
      }
      if (!childExited && !childSpawnFailed) {
        await this.#terminateChild(child);
      }
      throw error;
    }

    this.ready = true;
    this.serverInfo = init;
    this.#touchActivity();
    this.emit("online", init);
    return init;
  }

  async request(method, params = {}, { skipStart = false, timeoutMs = 30000 } = {}) {
    if (!skipStart) await this.start();
    if (!this.child?.stdin?.writable) throw new Error("Codex app-server is not writable");

    if (method === "turn/start" && typeof params?.threadId === "string" && params.threadId && !this.loadedThreads.has(params.threadId)) {
      await this.request("thread/resume", { threadId: params.threadId }, { skipStart: true, timeoutMs });
    }

    this.#touchActivity();
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      let writeHandle = null;
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        writeHandle?.cancel?.();
        this.#touchActivity();
        reject(new Error(`Codex RPC timeout: ${method}`));
      }, timeoutMs);

      const pendingEntry = {
        method,
        resolve: value => {
          clearTimeout(timer);
          if (method === "thread/start") {
            const threadId = value?.thread?.id || value?.threadId;
            if (threadId) this.loadedThreads.add(String(threadId));
          } else if (method === "thread/resume") {
            const threadId = value?.thread?.id || params?.threadId;
            if (threadId) this.loadedThreads.add(String(threadId));
          } else if (method === "turn/start") {
            if (params?.threadId) this.loadedThreads.add(String(params.threadId));
            const turnId = value?.turn?.id || value?.turnId || params?.threadId || String(id);
            this.activeTurns.add(String(turnId));
          } else if (method === "turn/interrupt") {
            if (params?.turnId) this.activeTurns.delete(String(params.turnId));
            else if (params?.threadId) this.activeTurns.delete(String(params.threadId));
          }
          this.#touchActivity();
          resolve(value);
        },
        reject: error => {
          clearTimeout(timer);
          this.#touchActivity();
          reject(error);
        }
      };

      this.pending.set(String(id), pendingEntry);

      try {
        writeHandle = this.#enqueueWrite({ id, method, params });
      } catch (error) {
        this.pending.delete(String(id));
        clearTimeout(timer);
        this.#touchActivity();
        reject(error);
        return;
      }

      writeHandle.promise.catch(error => {
        const current = this.pending.get(String(id));
        if (current !== pendingEntry) return;
        this.pending.delete(String(id));
        pendingEntry.reject(error);
      });
    });
  }

  notify(method, params) {
    this.#touchActivity();
    const message = params === undefined ? { method } : { method, params };
    const handle = this.#enqueueWrite(message);
    handle.promise.catch(() => {});
    return handle.promise;
  }

  async #checkCliCached() {
    const fresh = this.cliCheckCache.at > 0 && (this.now() - this.cliCheckCache.at) < CLI_CHECK_CACHE_TTL_MS;
    if (fresh) return this.cliCheckCache;
    try {
      await this.prepareCli(this.bin);
      this.cliCheckCache = { at: this.now(), ok: true, error: null, code: null };
    } catch (error) {
      this.cliCheckCache = {
        at: this.now(),
        ok: false,
        error: errorMessage(error),
        code: launchCode(error) || error?.code || null
      };
    }
    return this.cliCheckCache;
  }

  async health({ allowStart = !this.onDemand } = {}) {
    if (this.ready && this.child && !this.child.killed) {
      return {
        online: true,
        ready: true,
        sleeping: false,
        onDemand: this.onDemand,
        state: "running",
        bin: this.bin,
        cwd: this.cwd,
        serverInfo: this.serverInfo ?? null
      };
    }

    if (!allowStart) {
      const cli = await this.#checkCliCached();
      if (!cli.ok) {
        this.launchCode = cli.code;
        this.lastError = cli.error;
        return {
          online: false,
          ready: false,
          sleeping: false,
          onDemand: this.onDemand,
          state: "unavailable",
          bin: this.bin,
          cwd: this.cwd,
          error: this.lastError,
          ...(this.launchCode ? { code: this.launchCode } : {})
        };
      }
      return {
        online: true,
        ready: false,
        sleeping: true,
        onDemand: this.onDemand,
        state: "sleeping",
        bin: this.bin,
        cwd: this.cwd,
        serverInfo: null
      };
    }

    try {
      const info = await this.start();
      return {
        online: true,
        ready: this.ready,
        sleeping: false,
        onDemand: this.onDemand,
        state: "running",
        bin: this.bin,
        cwd: this.cwd,
        serverInfo: info ?? null
      };
    } catch (error) {
      this.launchCode = launchCode(error);
      this.lastError = errorMessage(error);
      return {
        online: false,
        ready: false,
        sleeping: false,
        onDemand: this.onDemand,
        state: "unavailable",
        bin: this.bin,
        cwd: this.cwd,
        error: this.lastError,
        ...(this.launchCode ? { code: this.launchCode } : {})
      };
    }
  }

  isBusy() {
    return (
      Boolean(this.starting) ||
      this.pending.size > 0 ||
      this.serverRequests.size > 0 ||
      this.activeTurns.size > 0 ||
      this.#hasPendingStdinWrites()
    );
  }

  async sleepIfIdle({ force = false } = {}) {
    if (!this.child || this.child.killed) {
      return { slept: false, reason: "not_running" };
    }
    if (!force && this.isBusy()) {
      return { slept: false, reason: "busy" };
    }
    this.stop({ reason: "idle" });
    return { slept: true };
  }

  stop({ reason = "shutdown" } = {}) {
    this.#startEpoch += 1;
    this.#clearIdleTimer();
    const child = this.child;
    if (!child) return;

    const wasBackpressured = Boolean(this.stdinState?.waitingDrain);
    const stopError = reason !== "idle"
      ? new Error(`codex app-server stopped (${reason})`)
      : new Error("codex app-server entered low-memory sleep");

    // Detach before killing so the child's exit event does not emit a spurious error.
    this.#closeStdin(stopError);
    this.child = null;
    this.#detachChild?.();
    this.stdoutReader?.close?.();
    this.stdoutReader = null;
    this.ready = false;
    this.serverInfo = null;
    this.activeTurns.clear();
    this.loadedThreads.clear();
    this.#clearServerRequests();
    this.#rejectAll(stopError);

    if (wasBackpressured) {
      try { child.stdin?.destroy?.(); } catch { /* ignore */ }
    } else {
      try { child.stdin?.end?.(); } catch { /* ignore */ }
    }

    void this.#terminateChild(child);

    if (reason === "idle") {
      this.emit("sleeping", { reason: "idle" });
    }
  }

  #terminateChild(child) {
    if (!child) return Promise.resolve();
    const existing = this.#terminatingChildren.get(child);
    if (existing) return existing;

    if (
      (child.exitCode !== null && child.exitCode !== undefined) ||
      (child.signalCode !== null && child.signalCode !== undefined)
    ) {
      return Promise.resolve();
    }

    const promise = new Promise(resolve => {
      let settled = false;
      let forceTimer = null;
      let hardTimer = null;
      const ignoreError = () => {};

      const finish = () => {
        if (settled) return;
        settled = true;
        if (forceTimer) clearTimeout(forceTimer);
        if (hardTimer) clearTimeout(hardTimer);
        child.off?.("exit", onExit);
        child.removeListener?.("exit", onExit);
        child.off?.("close", onExit);
        child.removeListener?.("close", onExit);
        child.off?.("error", ignoreError);
        child.removeListener?.("error", ignoreError);
        resolve();
      };

      const onExit = () => finish();

      child.on?.("error", ignoreError);
      child.once?.("exit", onExit);
      child.once?.("close", onExit);

      try { child.stdin?.end?.(); } catch { /* ignore */ }
      try { child.kill?.("SIGTERM"); } catch { /* ignore */ }

      if (
        (child.exitCode !== null && child.exitCode !== undefined) ||
        (child.signalCode !== null && child.signalCode !== undefined)
      ) {
        finish();
        return;
      }

      forceTimer = setTimeout(() => {
        forceTimer = null;
        if (settled) return;
        try {
          if (child.exitCode == null && child.signalCode == null) {
            child.kill?.("SIGKILL");
          }
        } catch {
          // Ignore already exited child.
        }
        if (
          (child.exitCode !== null && child.exitCode !== undefined) ||
          (child.signalCode !== null && child.signalCode !== undefined)
        ) {
          finish();
          return;
        }
        // Bounded fallback for non-OS mock streams whose kill() never emits exit.
        hardTimer = setTimeout(finish, Math.min(this.killGraceMs, 500));
        hardTimer.unref?.();
      }, this.killGraceMs);
      forceTimer.unref?.();
    });

    this.#terminatingChildren.set(child, promise);
    return promise;
  }

  close() {
    this.stop({ reason: "shutdown" });
  }

  runtimeState() {
    const running = Boolean(this.child && !this.child.killed);
    const state = this.starting
      ? "starting"
      : running
        ? "running"
        : this.onDemand
          ? (this.cliCheckCache.at > 0 && !this.cliCheckCache.ok ? "unavailable" : "sleeping")
          : "stopped";
    return {
      state,
      pid: running && Number.isInteger(this.child?.pid) ? this.child.pid : null,
      lastUsedAt: this.lastActivityAt,
      idleMs: this.lastActivityAt ? Math.max(0, this.now() - this.lastActivityAt) : null,
      pendingRequests: this.pending.size,
      pendingApprovals: this.serverRequests.size,
      activeTurns: this.activeTurns.size,
      stdinQueueLength: this.stdinState ? this.stdinState.queue.length + (this.stdinState.inFlight ? 1 : 0) : 0,
      stdinQueueBytes: this.stdinState ? this.stdinState.queuedBytes + this.stdinState.inFlightBytes : 0,
      stdinBackpressured: Boolean(this.stdinState?.waitingDrain)
    };
  }

  respondApproval(id, decision, binding = undefined) {
    const key = String(id);
    const pending = this.serverRequests.get(key);
    if (!pending) throw new Error("Approval request is no longer pending");
    if (!APPROVAL_METHODS.has(pending.method)) {
      this.#removeServerRequest(key);
      try {
        const handle = this.#enqueueWrite({
          id: pending.id,
          error: {
            code: JSON_RPC_METHOD_NOT_FOUND,
            message: `Unsupported server request: ${pending.method}`
          }
        });
        handle.promise.catch(() => {});
      } catch {
        // Ignore if stdin is no longer writable.
      }
      throw new Error(`Unsupported server request: ${pending.method}`);
    }
    if (Number.isFinite(pending.expiresAt) && this.now() >= pending.expiresAt) {
      this.#removeServerRequest(key);
      const error = new Error("Approval request has expired");
      error.code = "APPROVAL_EXPIRED";
      throw error;
    }
    if (binding !== undefined && (binding === null || typeof binding !== "object")) {
      const error = new Error("Invalid approval binding context");
      error.code = "APPROVAL_BINDING_INVALID";
      throw error;
    }
    const pendingPrincipal = pending.principal ?? null;
    const callerPrincipal = binding?.principal != null ? String(binding.principal) : null;
    if (pendingPrincipal !== null && callerPrincipal !== pendingPrincipal) {
      const error = new Error("Approval principal mismatch");
      error.code = "APPROVAL_PRINCIPAL_MISMATCH";
      throw error;
    }
    const pendingThreadId = pending.threadId ?? null;
    const callerThreadId = binding?.threadId != null ? String(binding.threadId) : null;
    if (pendingThreadId !== null && callerThreadId !== null && callerThreadId !== pendingThreadId) {
      const error = new Error("Approval thread mismatch");
      error.code = "APPROVAL_THREAD_MISMATCH";
      throw error;
    }
    const pendingTurnId = pending.turnId ?? null;
    const callerTurnId = binding?.turnId != null ? String(binding.turnId) : null;
    if (pendingTurnId !== null && callerTurnId !== null && callerTurnId !== pendingTurnId) {
      const error = new Error("Approval turn mismatch");
      error.code = "APPROVAL_TURN_MISMATCH";
      throw error;
    }
    if (!APPROVAL_DECISIONS.has(decision)) {
      throw new Error("Unsupported approval decision");
    }

    this.#touchActivity();
    const handle = this.#enqueueWrite({ id: pending.id, result: { decision } });
    handle.promise.catch(() => {});
    this.#removeServerRequest(key);
    return handle.promise;
  }

  #handleOversizedFrame({ bytes, maxBytes }) {
    const message = `Codex stdout frame exceeded limit (${maxBytes} bytes)`;
    this.lastError = message;
    this.emit("frame-error", {
      code: "frame_too_large",
      bytes,
      maxBytes,
      message
    });
  }

  #handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return;
    }

    this.#touchActivity();

    const hasValidId =
      typeof message.id === "string" ||
      (typeof message.id === "number" && Number.isFinite(message.id));

    if (hasValidId && !("method" in message)) {
      const pending = this.pending.get(String(message.id));
      if (!pending) return;
      this.pending.delete(String(message.id));

      if ("error" in message) {
        const errorObj = message.error && typeof message.error === "object" ? message.error : null;
        const error = new Error(
          typeof errorObj?.message === "string" && errorObj.message
            ? errorObj.message
            : `Codex RPC failed: ${pending.method}`
        );
        error.data = errorObj?.data;
        pending.reject(error);
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (hasValidId && typeof message.method === "string" && message.method.length > 0) {
      const params = message.params && typeof message.params === "object" && !Array.isArray(message.params)
        ? message.params
        : {};
      this.#handleServerRequest({
        id: message.id,
        method: message.method,
        params
      });
      return;
    }

    if (!("id" in message) && typeof message.method === "string" && message.method.length > 0) {
      const params = message.params && typeof message.params === "object" && !Array.isArray(message.params)
        ? message.params
        : {};
      if (message.method === "serverRequest/resolved") {
        const requestId = params?.requestId ?? params?.id;
        if (requestId !== undefined && requestId !== null) {
          this.#removeServerRequest(String(requestId));
        }
      } else if (message.method === "turn/started") {
        const turnId = params?.turn?.id || params?.turnId || params?.threadId;
        if (turnId) this.activeTurns.add(String(turnId));
      } else if (TURN_END_NOTIFICATIONS.has(message.method)) {
        const turnId = params?.turn?.id || params?.turnId;
        const threadId = params?.threadId || params?.turn?.threadId;
        if (turnId) this.activeTurns.delete(String(turnId));
        if (threadId) this.activeTurns.delete(String(threadId));
        if (!turnId && !threadId) this.activeTurns.clear();
      }
      this.emit("notification", {
        method: message.method,
        params
      });
    }
  }

  #handleServerRequest(message) {
    const record = {
      id: message.id,
      method: message.method,
      params: message.params ?? {}
    };

    if (!APPROVAL_METHODS.has(message.method)) {
      const error = {
        code: JSON_RPC_METHOD_NOT_FOUND,
        message: `Unsupported server request: ${message.method}`
      };
      let responded = false;
      try {
        const handle = this.#enqueueWrite({ id: message.id, error });
        handle.promise.catch(() => {});
        responded = true;
      } catch {
        // Ignore if stdin is no longer writable.
      }
      this.emit("server-request-rejected", {
        ...record,
        reason: "unsupported",
        error,
        responded
      });
      this.emit("server-request", {
        ...record,
        unsupported: true,
        rejected: true
      });
      return;
    }

    const key = String(message.id);
    const params = record.params && typeof record.params === "object" ? record.params : {};
    const createdAt = this.now();
    const boundRecord = {
      ...record,
      threadId: params.threadId != null
        ? String(params.threadId)
        : params.thread?.id != null
          ? String(params.thread.id)
          : null,
      turnId: params.turnId != null
        ? String(params.turnId)
        : params.turn?.id != null
          ? String(params.turn.id)
          : null,
      principal: params.principal != null
        ? String(params.principal)
        : params.userId != null
          ? String(params.userId)
          : params.subject != null
            ? String(params.subject)
            : null,
      createdAt,
      expiresAt: createdAt + this.approvalTimeoutMs
    };
    this.#removeServerRequest(key);
    this.serverRequests.set(key, boundRecord);
    const timer = setTimeout(() => {
      this.#timeoutServerRequest(key);
    }, this.approvalTimeoutMs);
    timer.unref?.();
    this.serverRequestTimers.set(key, timer);
    this.emit("server-request", boundRecord);
  }

  #timeoutServerRequest(key) {
    const pending = this.#removeServerRequest(key);
    if (!pending) return;

    let responded = false;
    try {
      const handle = this.#enqueueWrite({ id: pending.id, result: { decision: "decline" } });
      handle.promise.catch(() => {});
      responded = true;
    } catch {
      // Ignore if stdin is no longer writable.
    }

    this.#touchActivity();
    this.emit("server-request-timeout", {
      id: pending.id,
      method: pending.method,
      params: pending.params,
      decision: "decline",
      responded
    });
  }

  #removeServerRequest(key) {
    const timer = this.serverRequestTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.serverRequestTimers.delete(key);
    }
    const pending = this.serverRequests.get(key);
    this.serverRequests.delete(key);
    return pending ?? null;
  }

  #clearServerRequests() {
    for (const timer of this.serverRequestTimers.values()) {
      clearTimeout(timer);
    }
    this.serverRequestTimers.clear();
    this.serverRequests.clear();
  }

  #hasPendingStdinWrites() {
    return Boolean(this.stdinState && (this.stdinState.waitingDrain || this.stdinState.queue.length > 0));
  }

  #isStdinWritable(state) {
    const stdin = state?.stdin;
    return Boolean(
      state &&
      !state.closed &&
      stdin &&
      stdin.writable &&
      !stdin.destroyed &&
      !stdin.writableEnded
    );
  }

  #attachStdin(child) {
    this.#closeStdin(new Error("Codex app-server stdin replaced"));
    const stdin = child?.stdin;
    if (!stdin) return null;

    const state = {
      child,
      stdin,
      queue: [],
      queuedBytes: 0,
      inFlight: null,
      inFlightBytes: 0,
      waitingDrain: false,
      pumping: false,
      drainTimer: null,
      closed: false,
      closeError: null,
      onEntryDrain: null,
      cleanup: null
    };

    const onDrain = () => {
      if (this.stdinState !== state || state.closed) return;
      state.waitingDrain = false;
      state.onEntryDrain?.();
    };

    const onError = err => {
      if (this.stdinState !== state || state.closed) return;
      const error = err instanceof Error ? err : new Error(errorMessage(err));
      if (!error.code) error.code = "CODEX_STDIN_ERROR";
      this.#handleStdinFailure(state, error);
    };

    const onClose = () => {
      if (this.stdinState !== state || state.closed) return;
      const error = createBackpressureError("Codex app-server stdin closed", "CODEX_STDIN_CLOSED");
      this.#handleStdinFailure(state, error);
    };

    stdin.on?.("drain", onDrain);
    stdin.on?.("error", onError);
    stdin.on?.("close", onClose);

    state.cleanup = () => {
      stdin.off?.("drain", onDrain);
      stdin.off?.("close", onClose);
      if (typeof stdin.off === "function") {
        stdin.off("error", onError);
        stdin.on?.("error", ignoreStreamError);
      }
    };

    this.stdinState = state;
    return state;
  }

  #ensureStdinState() {
    if (!this.child?.stdin) {
      throw createBackpressureError("Codex app-server is offline", "CODEX_STDIN_OFFLINE");
    }
    if (
      this.stdinState &&
      this.stdinState.child === this.child &&
      this.stdinState.stdin === this.child.stdin
    ) {
      return this.stdinState;
    }
    return this.#attachStdin(this.child);
  }

  #clearDrainTimer(state) {
    if (state?.drainTimer) {
      clearTimeout(state.drainTimer);
      state.drainTimer = null;
    }
  }

  #startDrainTimer(state) {
    this.#clearDrainTimer(state);
    state.drainTimer = setTimeout(() => {
      state.drainTimer = null;
      if (this.stdinState !== state || state.closed || (!state.waitingDrain && !state.inFlight)) return;
      const error = createBackpressureError(
        `Codex stdin backpressure timeout after ${this.stdinDrainTimeoutMs}ms`,
        "CODEX_STDIN_DRAIN_TIMEOUT"
      );
      this.#handleStdinFailure(state, error);
    }, this.stdinDrainTimeoutMs);
    state.drainTimer.unref?.();
  }

  #closeStdin(error, targetState = this.stdinState) {
    const state = targetState;
    if (!state) return;
    if (this.stdinState === state) {
      this.stdinState = null;
    }
    if (state.closed) return;

    state.closed = true;
    state.closeError = error;
    state.waitingDrain = false;
    state.onEntryDrain = null;
    this.#clearDrainTimer(state);
    state.cleanup?.();
    state.cleanup = null;

    const inFlight = state.inFlight;
    state.inFlight = null;
    state.inFlightBytes = 0;

    const queued = state.queue.splice(0, state.queue.length);
    state.queuedBytes = 0;

    if (inFlight) inFlight.reject(error);
    for (const entry of queued) {
      if (!entry.cancelled) entry.reject(error);
    }
  }

  #handleStdinFailure(state, error) {
    if (state.closed) return;
    const child = state.child;
    this.#closeStdin(error, state);
    if (this.child !== child) return;

    this.#clearIdleTimer();
    this.child = null;
    this.#detachChild?.();
    this.stdoutReader?.close?.();
    this.stdoutReader = null;
    this.ready = false;
    this.serverInfo = null;
    this.lastError = errorMessage(error);
    this.activeTurns.clear();
    this.loadedThreads.clear();
    this.#rejectAll(error);
    this.#clearServerRequests();

    try { child.stdin?.destroy?.(); } catch { /* ignore */ }
    void this.#terminateChild(child);

    this.emit("offline", { error: this.lastError, ...(error?.code ? { code: error.code } : {}) });
  }

  #enqueueWrite(message) {
    const state = this.#ensureStdinState();
    if (!this.#isStdinWritable(state)) {
      throw state.closeError || createBackpressureError("Codex app-server is offline", "CODEX_STDIN_OFFLINE");
    }

    const payload = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
    const bytes = payload.length;

    if (bytes > this.maxStdinQueueBytes) {
      throw createBackpressureError(
        `Codex stdin payload exceeds queue byte limit (${bytes} > ${this.maxStdinQueueBytes})`
      );
    }

    const pendingCount = state.queue.length + (state.inFlight ? 1 : 0);
    if (pendingCount >= this.maxStdinQueueMessages) {
      throw createBackpressureError(
        `Codex stdin queue is full (${pendingCount}/${this.maxStdinQueueMessages} messages)`
      );
    }

    const pendingBytes = state.queuedBytes + state.inFlightBytes;
    if (pendingBytes + bytes > this.maxStdinQueueBytes) {
      throw createBackpressureError(
        `Codex stdin queue byte limit exceeded (${pendingBytes + bytes} > ${this.maxStdinQueueBytes})`
      );
    }

    let resolveWrite;
    let rejectWrite;
    const promise = new Promise((resolve, reject) => {
      resolveWrite = resolve;
      rejectWrite = reject;
    });

    const entry = {
      payload,
      bytes,
      cancelled: false,
      resolve: resolveWrite,
      reject: rejectWrite
    };

    state.queue.push(entry);
    state.queuedBytes += bytes;
    this.#pumpStdin(state);

    return {
      promise,
      cancel: () => {
        if (entry.cancelled) return;
        const idx = state.queue.indexOf(entry);
        if (idx === -1) return;
        entry.cancelled = true;
        state.queue.splice(idx, 1);
        state.queuedBytes -= entry.bytes;
        resolveWrite();
      }
    };
  }

  #pumpStdin(state) {
    if (this.stdinState !== state || state.closed || state.pumping) return;
    state.pumping = true;
    try {
      while (
        this.stdinState === state &&
        !state.closed &&
        !state.inFlight &&
        !state.waitingDrain &&
        state.queue.length > 0
      ) {
        const entry = state.queue.shift();
        state.queuedBytes -= entry.bytes;
        if (entry.cancelled) continue;

        if (!this.#isStdinWritable(state)) {
          const error = state.closeError || createBackpressureError("Codex app-server stdin is closed", "CODEX_STDIN_CLOSED");
          entry.reject(error);
          this.#handleStdinFailure(state, error);
          return;
        }

        state.inFlight = entry;
        state.inFlightBytes = entry.bytes;

        let callbackCalled = false;
        let callbackError = null;
        let writeReturned = false;
        let canContinue = true;

        const finishIfReady = () => {
          if (this.stdinState !== state || state.inFlight !== entry) return;
          if (!writeReturned || !callbackCalled) return;
          if (!canContinue && state.waitingDrain) return;

          this.#clearDrainTimer(state);
          state.inFlight = null;
          state.inFlightBytes = 0;

          if (callbackError) {
            entry.reject(callbackError);
            this.#handleStdinFailure(state, callbackError);
            return;
          }

          entry.resolve();
          if (!state.pumping) {
            this.#pumpStdin(state);
          }
        };

        state.onEntryDrain = finishIfReady;

        try {
          canContinue = state.stdin.write(entry.payload, err => {
            callbackCalled = true;
            callbackError = err || null;
            finishIfReady();
          });
        } catch (syncError) {
          callbackCalled = true;
          callbackError = syncError;
        }

        writeReturned = true;
        if (state.closed || state.inFlight !== entry) {
          continue;
        }

        if (callbackError) {
          finishIfReady();
          return;
        }

        if (!canContinue) {
          state.waitingDrain = true;
        }

        if (!callbackCalled || state.waitingDrain) {
          this.#startDrainTimer(state);
        }

        finishIfReady();
      }
    } finally {
      state.pumping = false;
    }
  }

  #rejectAll(error) {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  #touchActivity() {
    this.lastActivityAt = this.now();
    if (this.onDemand && this.child && !this.child.killed) {
      this.#scheduleIdleTimer();
    }
  }

  #clearIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  #scheduleIdleTimer() {
    this.#clearIdleTimer();
    if (!this.onDemand || !this.child || this.child.killed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.onDemand || !this.child || this.child.killed) return;
      if (this.isBusy()) {
        this.#scheduleIdleTimer();
        return;
      }
      this.stop({ reason: "idle" });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }
}
