#!/usr/bin/env node
import { runBrowserMcp } from "./browser-mcp.mjs";
import { issueTerminalPairing } from "./pairing-qr.mjs";
import { connectMobile, localMobileTarget } from "./mobile-login.mjs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DevMoterClient,
  DevMoterError,
  createEventEnvelope
} from "../sdk/index.mjs";

export const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,
  NOT_FOUND: 4,
  SERVER: 5,
  TASK_FAILED: 6
});

function usage() {
  return [
    "DevMoter FAST CLI",
    "",
    "Usage:",
    "  devmoter                (no arguments, installed command) back up uncommitted work, update to the latest main, rebuild, restart",
    "  devmoter up             same as above",
    "  devmoter status [--json]",
    "  devmoter pair [--origin <https-origin>] [--device-token-file <path>]   (existing login required)",
    "  devmoter connect --origin <https-origin>   (host-approved mobile sign-in; local CLI only)",
    "  devmoter projects [--json]",
    "  devmoter open <project> [--browser] [--json]",
    "  devmoter sessions [--project <id|name>] [--agent <name>] [--status <state>] [--backend <name>] [--json]",
    '  devmoter task --project <id|name> --agent <name> --task <text> [--backend opencode|codex] [--model <id>] [--json|--stream-json]',
    "  devmoter browser-mcp [--url http://127.0.0.1:<port>] [--token-file <path>]   (MCP stdio server; token from --token-file or DEVMOTER_BROWSER_TOKEN)",
    "",
    "Global:",
    "  --url <url>             DevMoter server (or DEVMOTER_URL)",
    "  --username <name>       Basic auth username (or DEVMOTER_AUTH_USERNAME)",
    "  --password-file <path>  Read Basic auth password from a private file",
    "",
    "Password lookup order:",
    "  --password-file, DEVMOTER_AUTH_PASSWORD, then the local DevMoter password file",
    "",
    "Exit codes: 0 success, 2 usage, 4 not found, 5 server/network error, 6 task failed."
  ].join("\n");
}

export function parseArgs(argv) {
  const args = [...argv];
  const options = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i];
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    if (["json", "stream-json", "browser", "help"].includes(key)) {
      options[key] = true;
      continue;
    }
    const next = args[i + 1];
    if (!next || next.startsWith("--")) throw new Error("--" + key + " requires a value");
    options[key] = next;
    i += 1;
  }
  return { command: positional.shift() || "", positional, options };
}

function assertValidBaseUrl(baseUrl) {
  let base;
  try {
    base = baseUrl instanceof URL ? new URL(baseUrl.href) : new URL(String(baseUrl ?? ""));
  } catch {
    throw new Error("Invalid DevMoter base URL");
  }
  if (!["http:", "https:"].includes(base.protocol) || base.origin === "null") {
    throw new Error("Invalid DevMoter base URL");
  }
  return base;
}

function parseOpenUrl(rawUrl, base) {
  if (typeof rawUrl !== "string") {
    throw new DevMoterError("Server returned an invalid browser launch URL", {
      code: "invalid_launch_url"
    });
  }
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    throw new DevMoterError("Invalid browser launch URL: control characters are not allowed", {
      code: "invalid_launch_url"
    });
  }
  const raw = rawUrl.trim();
  if (!raw) {
    throw new DevMoterError("Server returned an empty browser launch URL", {
      code: "invalid_launch_url"
    });
  }
  if (raw.startsWith("-")) {
    throw new DevMoterError("Invalid browser launch URL: URL must not begin with '-'", {
      code: "invalid_launch_url"
    });
  }
  if (raw !== rawUrl) {
    throw new DevMoterError("Invalid browser launch URL: leading or trailing whitespace is not allowed", {
      code: "invalid_launch_url"
    });
  }
  if (raw.startsWith("//") || raw.startsWith("\\\\")) {
    throw new DevMoterError("Invalid browser launch URL: protocol-relative URLs are not allowed", {
      code: "invalid_launch_url"
    });
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new DevMoterError("Invalid browser launch URL: only http and https URLs are allowed", {
      code: "invalid_launch_url"
    });
  }

  let parsed;
  try {
    parsed = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, base);
  } catch {
    throw new DevMoterError("Invalid browser launch URL: malformed URL", {
      code: "invalid_launch_url"
    });
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DevMoterError("Invalid browser launch URL: only http and https URLs are allowed", {
      code: "invalid_launch_url"
    });
  }
  if (parsed.username || parsed.password) {
    throw new DevMoterError("Invalid browser launch URL: embedded credentials are not allowed", {
      code: "invalid_launch_url"
    });
  }
  const normalized = parsed.href;
  if (!/^https?:\/\//i.test(normalized) || normalized.startsWith("-")) {
    throw new DevMoterError("Invalid browser launch URL", {
      code: "invalid_launch_url"
    });
  }
  return parsed;
}

export function validateBrowserUrl(rawUrl, baseUrl) {
  const base = assertValidBaseUrl(baseUrl);
  const parsed = parseOpenUrl(rawUrl, base);
  if (parsed.origin !== base.origin) {
    throw new DevMoterError(
      `Invalid browser launch URL: origin ${parsed.origin} does not match ${base.origin}`,
      { code: "invalid_launch_url" }
    );
  }
  return parsed.href;
}

function writeJson(value, stdout = process.stdout) {
  stdout.write(JSON.stringify(value) + "\n");
}

function printTable(rows, columns, stdout = process.stdout) {
  if (!rows.length) return;
  const widths = columns.map(col =>
    Math.max(col.label.length, ...rows.map(row => String(row[col.key] ?? "").length))
  );
  stdout.write(columns.map((col, i) => col.label.padEnd(widths[i])).join("  ") + "\n");
  for (const row of rows) {
    stdout.write(columns.map((col, i) => String(row[col.key] ?? "").padEnd(widths[i])).join("  ") + "\n");
  }
}

export function fixedBrowserCommand(url, baseUrl, platform = process.platform) {
  const safeUrl = validateBrowserUrl(url, baseUrl);
  if (platform === "darwin") return ["open", [safeUrl]];
  if (platform === "win32") {
    return ["rundll32", ["url.dll,FileProtocolHandler", safeUrl]];
  }
  return ["xdg-open", [safeUrl]];
}

function isLocalUrl(value) {
  try {
    const host = new URL(String(value || "http://127.0.0.1:8787")).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

async function readPasswordFile(path) {
  const value = (await readFile(path, "utf8")).trim();
  if (!value) throw new Error("DevMoter password file is empty");
  return value;
}

export async function resolveCliAuth(options = {}, env = process.env) {
  const baseUrl = options.url || env.DEVMOTER_URL || "http://127.0.0.1:8787";
  const username = options.username || env.DEVMOTER_AUTH_USERNAME || "devmoter";

  if (options["password-file"]) {
    return {
      username,
      password: await readPasswordFile(String(options["password-file"]))
    };
  }
  if (env.DEVMOTER_AUTH_PASSWORD) {
    return { username, password: String(env.DEVMOTER_AUTH_PASSWORD) };
  }
  if (isLocalUrl(baseUrl)) {
    try {
      const path = join(
        env.XDG_CONFIG_HOME || join(homedir(), ".config"),
        "opencode-pocket",
        "devmoter-auth-password"
      );
      return { username, password: await readPasswordFile(path) };
    } catch {
      return { username, password: "" };
    }
  }
  return { username, password: "" };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const env = deps.env || process.env;
  const spawnImpl = deps.spawnImpl || spawn;
  const platform = deps.platform || process.platform;

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write((error instanceof Error ? error.message : String(error)) + "\n\n" + usage() + "\n");
    return EXIT.USAGE;
  }

  const { command, positional, options } = parsed;
  if (options.help || !command) {
    stdout.write(usage() + "\n");
    return options.help ? EXIT.OK : EXIT.USAGE;
  }

  if (command === "up") {
    const script = fileURLToPath(new URL("../scripts/devmoter-up.sh", import.meta.url));
    const child = spawn("bash", [script], { stdio: "inherit" });
    return await new Promise(resolve => {
      child.on("error", () => resolve(EXIT.SERVER));
      child.on("exit", code => resolve(code ?? EXIT.SERVER));
    });
  }

  if (command === "browser-mcp") {
    try {
      await runBrowserMcp({
        baseUrl: options.url || env.DEVMOTER_URL || "http://127.0.0.1:" + (env.POCKET_PORT || 8787),
        tokenFile: options["token-file"],
        env,
        stdin: deps.stdin || process.stdin,
        stdout,
        fetchImpl: deps.fetchImpl
      });
      return EXIT.OK;
    } catch (error) {
      stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
      return EXIT.USAGE;
    }
  }

  if (command === "connect") {
    try {
      if (positional.length || options.json || options["stream-json"] || options["device-token-file"]) throw new Error("connect requires an interactive host terminal");
      const baseUrl = options.url || env.DEVMOTER_URL || "http://127.0.0.1:" + (env.POCKET_PORT || 8787);
      const publicOrigin = options.origin || env.DEVMOTER_PUBLIC_ORIGIN;
      localMobileTarget(baseUrl, publicOrigin);
      const auth = await resolveCliAuth({ ...options, url: baseUrl }, env);
      await connectMobile({ baseUrl, publicOrigin, auth, stdin: deps.stdin || process.stdin, stdout, fetchImpl: deps.fetchImpl });
      return EXIT.OK;
    } catch (error) {
      stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
      return EXIT.SERVER;
    }
  }

  let auth;
  try {
    auth = await resolveCliAuth(options, env);
  } catch (error) {
    stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    return EXIT.USAGE;
  }

  if (command === "pair") {
    try {
      if (positional.length || options.json || options["stream-json"]) throw new Error("pair requires an interactive terminal and does not support JSON output");
      const deviceToken = options["device-token-file"] ? await readPasswordFile(String(options["device-token-file"])) : "";
      await issueTerminalPairing({
        baseUrl: options.url || env.DEVMOTER_URL || "http://127.0.0.1:8787",
        publicOrigin: options.origin || env.DEVMOTER_PUBLIC_ORIGIN,
        auth, deviceToken, stdout, fetchImpl: deps.fetchImpl
      });
      return EXIT.OK;
    } catch (error) {
      stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
      return EXIT.SERVER;
    }
  }

  let client;
  try {
    client = new DevMoterClient({
      baseUrl: options.url || env.DEVMOTER_URL,
      username: auth.username,
      password: auth.password,
      fetchImpl: deps.fetchImpl
    });
  } catch (error) {
    stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    return EXIT.USAGE;
  }

  try {
    if (command === "status") {
      const health = await client.health();
      if (options.json) writeJson(health, stdout);
      else {
        const rows = Object.entries(health.backends || {}).map(([name, info]) => ({
          backend: name,
          state: info?.online ? "online" : "offline",
          version: info?.version || health.version || ""
        }));
        printTable(rows, [
          { key: "backend", label: "BACKEND" },
          { key: "state", label: "STATE" },
          { key: "version", label: "VERSION" }
        ], stdout);
      }
      return health.online ? EXIT.OK : EXIT.SERVER;
    }

    if (command === "projects") {
      const payload = await client.projects();
      const projects = payload.projects || [];
      if (options.json) writeJson(payload, stdout);
      else printTable(projects, [
        { key: "id", label: "ID" },
        { key: "name", label: "NAME" },
        { key: "available", label: "AVAILABLE" }
      ], stdout);
      return EXIT.OK;
    }

    if (command === "open") {
      const project = positional[0];
      if (!project) throw new Error("open requires a project id or name");
      const payload = await client.openProject(project);
      const launchUrl = parseOpenUrl(payload?.url, client.baseUrl).href;
      const browserCommand = options.browser ? fixedBrowserCommand(launchUrl, client.baseUrl, platform) : null;
      if (options.json) writeJson({ ...payload, url: launchUrl }, stdout);
      else stdout.write(launchUrl + "\n");
      if (browserCommand) {
        const [bin, args] = browserCommand;
        const child = spawnImpl(bin, args, { detached: true, stdio: "ignore" });
        child.unref();
      }
      return EXIT.OK;
    }

    if (command === "sessions") {
      const payload = await client.sessions({
        project: options.project || "",
        agent: options.agent || "",
        status: options.status || "",
        backend: options.backend || ""
      });
      const sessions = payload.sessions || [];
      if (options.json) writeJson(payload, stdout);
      else printTable(sessions, [
        { key: "backend", label: "BACKEND" },
        { key: "id", label: "ID" },
        { key: "title", label: "TITLE" },
        { key: "agent", label: "AGENT" },
        { key: "status", label: "STATUS" }
      ], stdout);
      return EXIT.OK;
    }

    if (command === "task") {
      const project = options.project;
      const agent = options.agent;
      const task = options.task;
      const backend = options.backend || "opencode";
      if (!project || !agent || !task) {
        throw new Error("task requires --project, --agent, and --task");
      }
      if (!["opencode", "codex"].includes(backend)) {
        throw new Error("--backend must be opencode or codex");
      }

      const opId = "cli-" + Date.now() + "-" + Math.random().toString(36).slice(2);
      const taskInput = {
        project,
        agent,
        task,
        backend,
        model: options.model || ""
      };

      if (options["stream-json"]) {
        writeJson(createEventEnvelope(
          "task.accepted",
          { project, agent, backend },
          { operationId: opId }
        ), stdout);

        let finalResult = null;
        for await (const event of client.streamTask(taskInput, { operationId: opId })) {
          writeJson(event, stdout);
          if (event?.type === "task.result") finalResult = event.data;
          if (event?.type === "task.error") finalResult = { status: "failed" };
        }

        return ["failed", "blocked"].includes(finalResult?.status)
          ? EXIT.TASK_FAILED
          : EXIT.OK;
      }

      const result = await client.runTask(taskInput, { operationId: opId });
      if (options.json) {
        writeJson(createEventEnvelope("task.result", result, { operationId: opId }), stdout);
      } else {
        stdout.write(String(result.output || result.message || "Task submitted") + "\n");
        if (result.sessionId) stderr.write("session: " + result.sessionId + "\n");
      }
      return ["failed", "blocked"].includes(result.status) ? EXIT.TASK_FAILED : EXIT.OK;
    }

    stderr.write("Unknown command: " + command + "\n\n" + usage() + "\n");
    return EXIT.USAGE;
  } catch (error) {
    const notFound = error instanceof DevMoterError && error.status === 404;
    const authError = error instanceof DevMoterError && error.status === 401;
    stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
    if (authError) {
      stderr.write("Provide DEVMOTER_AUTH_PASSWORD, --password-file, or use the local DevMoter password file.\n");
    }
    return notFound ? EXIT.NOT_FOUND : error instanceof DevMoterError ? EXIT.SERVER : EXIT.USAGE;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  process.exitCode = await main();
}
