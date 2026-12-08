import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { integrationChildEnv } from "./integrations.mjs";
import { redactSecretsInText } from "./secret-redaction.mjs";

const execute = promisify(execFile);
const MAX_PROMPT_BYTES = 16 * 1024;
const MAX_OUTPUT_BYTES = 512 * 1024;

function failure(status, publicMessage) {
  return Object.assign(new Error(publicMessage), { status, publicMessage });
}

// One headless planning request at a time. Do not accept executable, flags or
// paths from browsers. The HTTP route resolves the registered project.
export function createAntigravityRunner({ run = execute, env = process.env } = {}) {
  let active = false;
  return async function runAntigravity({ cwd, prompt, signal, redact = String }) {
    if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0") || Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) {
      throw failure(400, "Enter a prompt of at most 16 KiB.");
    }
    if (signal?.aborted) throw failure(400, "Request cancelled.");
    if (active) throw failure(409, "Antigravity is already running.");
    active = true;
    try {
      const bin = env.ANTIGRAVITY_BIN || env.AGY_BIN || "agy";
      const childEnv = integrationChildEnv("antigravity", env);
      // Headless requests cannot display interactive approval dialogs.
      // Never use auto mode or --dangerously-skip-permissions.
      const result = await run(bin, ["--mode=plan", "--print=" + prompt], {
        cwd, env: childEnv, shell: false, windowsHide: true,
        timeout: 120000, killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8", signal
      });
      const mask = value => redactSecretsInText(redact(String(value || "")), [env.GEMINI_API_KEY, env.GOOGLE_API_KEY].filter(Boolean));
      return { output: mask(result.stdout), notice: mask(result.stderr), mode: "plan" };
    } catch (error) {
      if (signal?.aborted) throw failure(400, "Request cancelled.");
      if (error?.code === "ENOENT" || error?.code === "EACCES") throw failure(503, "Antigravity CLI is missing or not executable.");
      if (error?.killed) throw failure(504, "Antigravity timed out.");
      throw failure(503, "Antigravity failed. Check CLI sign-in and configuration on the host.");
    } finally {
      active = false;
    }
  };
}
