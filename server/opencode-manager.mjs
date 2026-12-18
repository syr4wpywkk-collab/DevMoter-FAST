import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { assertCliReady, launchCode } from "./cli-launch.mjs";
import { DEFAULT_CLI_IDLE_TIMEOUT_MS } from "./cli-memory-mode.mjs";
import { errorMessage } from "./error-message.mjs";

const CLI_CHECK_CACHE_TTL_MS = 60_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function parseLoopbackTarget(baseUrl) {
  try {
    const parsed = new URL(String(baseUrl || ""));
    if (parsed.protocol !== "http:") return null;
    const hostname = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) return null;
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return {
      hostname: hostname === "[::1]" ? "::1" : hostname,
      port
    };
  } catch {
    return null;
  }
}

export class OpenCodeManager extends EventEmitter {
  constructor({
    bin = process.env.OPENCODE_BIN || "opencode",
    baseUrl = process.env.OPENCODE_URL || "http://127.0.0.1:49374",
    username = process.env.OPENCODE_SERVER_USERNAME || "opencode",
    password = process.env.OPENCODE_SERVER_PASSWORD || "",
    directory = process.env.OPENCODE_DIRECTORY || process.cwd(),
    onDemand = false,
    idleTimeoutMs = DEFAULT_CLI_IDLE_TIMEOUT_MS,
    readyTimeoutMs = 15_000,
    pollIntervalMs = 200,
    killGraceMs = 3_000,
    spawnImpl = spawn,
    prepareCli = assertCliReady,
    probeHealth = null,
    hasActiveSessions = null,
    now = () => Date.now()
  } = {}) {
    super();
    this.bin = bin;
    this.baseUrl = baseUrl;
    this.username = username;
    this.password = password;
    this.directory = directory;
    this.onDemand = Boolean(onDemand);
    this.idleTimeoutMs = Math.max(50, Number(idleTimeoutMs) || DEFAULT_CLI_IDLE_TIMEOUT_MS);
    this.readyTimeoutMs = Math.max(500, Number(readyTimeoutMs) || 15_000);
    this.pollIntervalMs = Math.max(20, Number(pollIntervalMs) || 200);
    this.killGraceMs = Math.max(100, Number(killGraceMs) || 3_000);
    this.spawnImpl = spawnImpl;
    this.prepareCli = prepareCli;
    this.probeHealth = probeHealth;
    this.hasActiveSessions = hasActiveSessions;
    this.now = now;

    this.child = null;
    this.ready = false;
    this.starting = null;
    this.stopping = false;
    this.stopPromise = null;
    this.externalDetected = false;
    this.activeRequests = 0;
    this.lastActivityAt = null;
    this.idleTimer = null;
    this.lastError = null;
    this.launchCode = null;
    this.cliCheckCache = { at: 0, ok: false, error: null, code: null };
  }

  isLoopbackManagedTarget() {
    return parseLoopbackTarget(this.baseUrl) !== null;
  }

  isSleeping() {
    return Boolean(this.onDemand && !this.child && !this.starting && !this.externalDetected);
  }

  configureLowMemory({ enabled, idleTimeoutMs } = {}) {
    const wasOnDemand = this.onDemand;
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
      if (wasOnDemand && !this.child && !this.externalDetected && this.isLoopbackManagedTarget()) {
        void this.ensureRunning({ leavingOnDemand: true }).catch(() => {});
      }
    }
  }

  beginRequest() {
    this.activeRequests += 1;
    this.touchActivity();
  }

  endRequest() {
    this.activeRequests = Math.max(0, this.activeRequests - 1);
    this.touchActivity();
  }

  touchActivity() {
    this.lastActivityAt = this.now();
    if (this.onDemand && this.child && !this.child.killed) {
      this.#scheduleIdleTimer();
    }
  }

  async ensureRunning({ leavingOnDemand = false } = {}) {
    if (this.child && !this.child.killed && this.ready) {
      this.touchActivity();
      return { started: false, managed: true };
    }
    if (this.starting) {
      return this.starting;
    }
    // In always-on mode the launch script/external supervisor owns OpenCode.
    // A request must never try to replace an unrecognised externally managed
    // server just because its optional health metadata is missing.
    if (!this.onDemand && (!leavingOnDemand || !this.isLoopbackManagedTarget() || this.externalDetected)) {
      return { started: false, managed: false };
    }

    this.starting = this.#startInternal();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async #startInternal() {
    if (this.stopPromise) {
      await this.stopPromise;
    }
    if (typeof this.probeHealth === "function") {
      const existing = await this.probeHealth().catch(() => ({ online: false }));
      if (existing?.online) {
        const wasExternal = this.externalDetected;
        this.externalDetected = true;
        this.lastError = null;
        this.launchCode = null;
        this.touchActivity();
        if (!wasExternal) this.emit("online", { external: true });
        return { started: false, managed: false, external: true };
      }
    }
    this.externalDetected = false;

    const target = parseLoopbackTarget(this.baseUrl);
    if (!target) {
      throw new Error("On-demand OpenCode startup requires a loopback http:// OPENCODE_URL");
    }

    const readyCli = await this.prepareCli(this.bin);
    this.cliCheckCache = { at: this.now(), ok: true, error: null, code: null };
    this.lastError = null;
    this.launchCode = null;
    this.ready = false;

    const env = {
      ...process.env,
      OPENCODE_SERVER_USERNAME: this.username,
      OPENCODE_SERVER_PASSWORD: this.password
    };
    const child = this.spawnImpl(
      readyCli.resolvedPath || this.bin,
      ["serve", "--hostname", target.hostname, "--port", String(target.port)],
      {
        cwd: this.directory,
        env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    this.child = child;
    child.stdout?.resume?.();
    child.stderr?.resume?.();

    let exitError = null;
    child.once("error", error => {
      exitError = error;
      this.lastError = errorMessage(error);
      this.launchCode = launchCode(error);
    });
    child.once("exit", (code, signal) => {
      const intentional = this.stopping;
      this.#clearIdleTimer();
      if (this.child === child) {
        this.child = null;
        this.ready = false;
      }
      this.stopping = false;
      if (intentional) {
        this.emit("sleeping", { backend: "opencode", reason: "idle" });
      } else {
        exitError = exitError || new Error(`opencode serve exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
        this.lastError = exitError.message;
        this.emit("offline", { backend: "opencode", error: this.lastError });
      }
    });

    const deadline = this.now() + this.readyTimeoutMs;
    while (this.now() < deadline) {
      if (exitError || this.child !== child || child.killed) {
        throw exitError || new Error("opencode serve exited before becoming ready");
      }
      if (typeof this.probeHealth === "function") {
        const probe = await this.probeHealth().catch(() => ({ online: false }));
        if (probe?.online) {
          this.ready = true;
          this.lastError = null;
          this.launchCode = null;
          this.touchActivity();
          this.emit("online", { backend: "opencode", managed: true });
          return { started: true, managed: true };
        }
      } else {
        this.ready = true;
        this.touchActivity();
        this.emit("online", { backend: "opencode", managed: true });
        return { started: true, managed: true };
      }
      await new Promise(resolve => setTimeout(resolve, this.pollIntervalMs));
    }

    this.stop({ reason: "startup_timeout" });
    throw new Error("Timed out waiting for on-demand opencode serve to become ready");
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
        code: launchCode(error) || error?.code || "failed"
      };
    }
    return this.cliCheckCache;
  }

  async health() {
    if (!this.onDemand) {
      return typeof this.probeHealth === "function"
        ? await this.probeHealth()
        : { online: false, status: null, error: "OpenCode probe unavailable" };
    }

    if (this.child && !this.child.killed && this.ready) {
      const live = typeof this.probeHealth === "function"
        ? await this.probeHealth()
        : { online: true, status: 200, directory: this.directory };
      return {
        ...live,
        onDemand: true,
        sleeping: false,
        managed: true,
        state: live.online ? "running" : "unavailable"
      };
    }

    if (!this.starting && !this.stopping && !this.stopPromise && (!this.child || this.child.killed) && typeof this.probeHealth === "function") {
      const live = await this.probeHealth();
      if (!this.starting && (!this.child || this.child.killed)) {
        if (live?.online) {
          const wasExternal = this.externalDetected;
          this.externalDetected = true;
          if (!wasExternal) this.emit("online", { external: true });
          return {
            ...live,
            onDemand: true,
            sleeping: false,
            managed: false,
            state: "external"
          };
        }
        this.externalDetected = false;
      }
    }

    if (!this.isLoopbackManagedTarget()) {
      const live = typeof this.probeHealth === "function"
        ? await this.probeHealth()
        : { online: false, status: null, error: "OpenCode probe unavailable" };
      return { ...live, onDemand: true, sleeping: false, managed: false };
    }

    const cli = await this.#checkCliCached();
    if (!cli.ok) {
      this.lastError = cli.error;
      this.launchCode = cli.code;
      return {
        online: false,
        ready: false,
        sleeping: false,
        onDemand: true,
        managed: true,
        state: "unavailable",
        status: null,
        error: cli.error,
        ...(cli.code ? { code: cli.code } : {})
      };
    }

    return {
      online: true,
      ready: false,
      sleeping: true,
      onDemand: true,
      managed: true,
      state: "sleeping",
      status: 200,
      directory: this.directory,
      project: null,
      version: null,
      apiVersion: null
    };
  }

  async #hasBusySessions() {
    if (typeof this.hasActiveSessions !== "function") return false;
    try {
      return Boolean(await this.hasActiveSessions());
    } catch {
      return false;
    }
  }

  async sleepIfIdle({ force = false } = {}) {
    if (!this.child || this.child.killed) {
      return { slept: false, reason: this.externalDetected ? "external" : "not_running" };
    }
    if (!force) {
      if (this.activeRequests > 0 || await this.#hasBusySessions()) {
        return { slept: false, reason: "busy" };
      }
      if (!this.child || this.child.killed) {
        return { slept: false, reason: "not_running" };
      }
      if (this.activeRequests > 0) {
        return { slept: false, reason: "busy" };
      }
    }
    const stopped = this.stop({ reason: "idle" });
    if (stopped) await stopped;
    return { slept: true };
  }

  stop({ reason = "shutdown" } = {}) {
    this.#clearIdleTimer();
    const child = this.child;
    if (!child) return this.stopPromise;
    if (child.exitCode !== null || child.signalCode !== null) {
      this.child = null;
      this.ready = false;
      this.stopping = false;
      return this.stopPromise;
    }
    this.stopping = reason === "idle";
    this.ready = false;

    const alreadyStopping = this.stopPromise;
    let stopPromise = alreadyStopping;
    if (!stopPromise) {
      stopPromise = new Promise(resolve => {
        let settled = false;
        let forceTimer = null;
        let safetyTimer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (forceTimer) clearTimeout(forceTimer);
          if (safetyTimer) clearTimeout(safetyTimer);
          resolve();
        };
        if (typeof child.once === "function") {
          child.once("exit", finish);
        }
        forceTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill("SIGKILL");
            }
          } catch {
            // Ignore already exited child.
          }
        }, this.killGraceMs);
        safetyTimer = setTimeout(finish, this.killGraceMs + 1_000);
        if (reason !== "idle") {
          forceTimer.unref?.();
          safetyTimer.unref?.();
        }
      }).finally(() => {
        if (this.stopPromise === stopPromise) {
          this.stopPromise = null;
        }
      });
      this.stopPromise = stopPromise;
    }

    try {
      child.kill("SIGTERM");
    } catch {
      // Ignore already exited child.
    }
    if (reason !== "idle") {
      this.child = null;
    }
    return stopPromise;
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
        : this.externalDetected
          ? "external"
          : this.onDemand
            ? (this.cliCheckCache.at > 0 && !this.cliCheckCache.ok ? "unavailable" : "sleeping")
            : "stopped";
    return {
      state,
      pid: running && Number.isInteger(this.child?.pid) ? this.child.pid : null,
      lastUsedAt: this.lastActivityAt,
      idleMs: this.lastActivityAt ? Math.max(0, this.now() - this.lastActivityAt) : null,
      activeRequests: this.activeRequests,
      managed: this.isLoopbackManagedTarget()
    };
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
      void (async () => {
        if (!this.onDemand || !this.child || this.child.killed) return;
        if (this.activeRequests > 0 || await this.#hasBusySessions()) {
          this.#scheduleIdleTimer();
          return;
        }
        if (!this.onDemand || !this.child || this.child.killed) return;
        if (this.activeRequests > 0) {
          this.#scheduleIdleTimer();
          return;
        }
        this.stop({ reason: "idle" });
      })();
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }
}
