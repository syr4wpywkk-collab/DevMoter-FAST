import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_DEFAULT_CONCURRENCY,
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_MODES,
  ANTIGRAVITY_PROMPT_LIMIT,
  antigravityArgs,
  antigravitySecretsFromEnv,
  assertAntigravityProjectAllowed,
  classifyAntigravityFailure,
  createAntigravityAdapter,
  createAntigravityAudit,
  createAntigravityRunRegistry,
  createAntigravitySessionStore,
  createAntigravityStreamParser,
  handleAntigravityChatRequest,
  inspectAntigravity,
  isAntigravityConversationId,
  isAntigravityRunId,
  listAntigravityAgents,
  listAntigravityConversations,
  listAntigravityExecutionOptions,
  listAntigravityModels,
  listAntigravityPlugins,
  parseAntigravityAgents,
  parseAntigravityConversations,
  parseAntigravityModels,
  parseAntigravityPlugins,
  publicAntigravityError,
  resolveAntigravityModelSelection,
  runAntigravityPrompt,
  validateAntigravityModelSelection,
  validateWorkspaceCwd,
  validateWorkspacePath
} from "../server/antigravity-adapter.mjs";

const CID = "c3b66b04-872b-4fbe-a3a4-058a026ef20a";
const RUN = "9b2f7c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b";

async function fakeAgy(script, name = "agy") {
  const dir = await mkdtemp(join(tmpdir(), "agy-test-"));
  const bin = join(dir, name);
  await writeFile(bin, `#!/usr/bin/env node\nconst dir = ${JSON.stringify(dir)};\n${script}\n`);
  await chmod(bin, 0o755);
  return { dir, bin };
}

function streamResult(text = "Hello") {
  return `
const out = l => process.stdout.write(JSON.stringify(l) + "\\n");
out({ event: "init", conversation_id: "${CID}", init: { cwd: process.cwd(), tools: [], permission_mode: "request-review" } });
out({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hel" } });
out({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command" } });
out({ event: "step_update", step_update: { conversation_id: "${CID}", step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "lo" } });
out({ event: "result", result: { conversation_id: "${CID}", status: "SUCCESS", response: ${JSON.stringify(text)} } });`;
}

test("antigravity args use the verified print stream-json shape and reject unsafe values", () => {
  assert.deepEqual(
    antigravityArgs("--not-a-flag hello", {
      conversationId: CID,
      model: "gemini-test-medium",
      cwd: "/work/project",
      mode: "auto",
      effort: "high",
      sandbox: true
    }),
    [
      "--input-format", "text",
      "--output-format", "stream-json",
      "--print-timeout", "0",
      "--conversation", CID,
      "--model", "gemini-test-medium",
      "--mode", "auto",
      "--effort", "high",
      "--sandbox",
      "--add-dir", "/work/project",
      "--print", "--not-a-flag hello"
    ]
  );
  assert.equal(antigravityArgs("hello").includes("--dangerously-skip-permissions"), false);
  assert.throws(() => antigravityArgs("hello", { conversationId: "../x y" }), /conversation id/);
  assert.throws(() => antigravityArgs("hello", { model: "--dangerously-skip-permissions" }), /model/);
  assert.throws(() => antigravityArgs("hello", { mode: "yolo" }), /mode/);
  assert.throws(() => antigravityArgs("hello", { effort: "ultra" }), /effort/);
  assert.throws(() => antigravityArgs(" "), /empty/);
});

test("stream parser understands canonical init, step_update, tool and result events", () => {
  const parser = createAntigravityStreamParser();
  const events = [
    JSON.stringify({ event: "init", conversation_id: CID, init: { cwd: "/p", tools: [] } }),
    "not json",
    JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: 0, state: "DONE", step_type: "user_input" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: 1, state: "ACTIVE", step_type: "agent_response", text_delta: "Hel" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "run_command" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "lo" } }),
    JSON.stringify({ event: "result", result: { conversation_id: CID, status: "SUCCESS", response: "Hello" } })
  ].flatMap(line => parser.push(line));
  assert.deepEqual(events, [
    { type: "session", sessionId: CID },
    { type: "delta", text: "Hel" },
    { type: "tool", name: "run_command" },
    { type: "delta", text: "lo" }
  ]);
  assert.deepEqual(parser.finish().text, "Hello".slice(0, 3) + "lo");
  assert.equal(parser.finish().sessionId, CID);
});

test("stream parser does not fall back to non-canonical Claude-style stream shapes", () => {
  const parser = createAntigravityStreamParser();
  const events = [
    JSON.stringify({ session_id: CID, type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "nope" } } }),
    JSON.stringify({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "bash" } } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "fallback" }] } }),
    JSON.stringify({ type: "result", is_error: false, result: "fallback" })
  ].flatMap(line => parser.push(line));
  assert.deepEqual(events, []);
  assert.deepEqual(parser.finish(), { text: "", sessionId: null, result: null });
});

test("runAntigravityPrompt spawns an argv array, streams output, and keeps unrelated secrets out of the child", async () => {
  const { dir, bin } = await fakeAgy(`
require("fs").writeFileSync(require("path").join(dir, "seen.json"), JSON.stringify({ argv: process.argv.slice(2), secret: process.env.GITHUB_TOKEN || null, gemini: process.env.GEMINI_API_KEY || null, cwd: process.cwd() }));
${streamResult("ok")}`);
  process.env.GITHUB_TOKEN = "must-not-leak";
  process.env.GEMINI_API_KEY = "allowed-test-key";
  try {
    const events = [];
    const reply = await runAntigravityPrompt({
      prompt: "hi --print-timeout injection",
      cwd: dir,
      bin,
      model: "gemini-test-medium",
      onEvent: event => events.push(event)
    });
    assert.deepEqual(reply, { text: "Hello", conversationId: CID, result: reply.result });
    assert.equal(reply.text, "Hello");
    assert.deepEqual(events.map(event => event.type), ["session", "delta", "tool", "delta"]);
    const seen = JSON.parse(await readFile(join(dir, "seen.json"), "utf8"));
    assert.deepEqual(seen.argv.slice(0, 6), ["--input-format", "text", "--output-format", "stream-json", "--print-timeout", "0"]);
    assert.equal(seen.argv.at(-2), "--print");
    assert.equal(seen.argv.at(-1), "hi --print-timeout injection");
    assert.equal(seen.argv.includes("--dangerously-skip-permissions"), false);
    assert.equal(seen.secret, null);
    assert.equal(seen.gemini, "allowed-test-key");
    assert.equal(seen.cwd, dir);
  } finally {
    delete process.env.GITHUB_TOKEN;
    delete process.env.GEMINI_API_KEY;
  }
});

test("not installed, authentication failure, abnormal exit, and permission denied are classified", async () => {
  await assert.rejects(runAntigravityPrompt({ prompt: "hi", cwd: tmpdir(), bin: "/nonexistent/agy" }), error => error.code === "not_installed");

  const auth = await fakeAgy(`process.stderr.write("Error: unauthorized, please sign in"); process.exit(1);`);
  await assert.rejects(runAntigravityPrompt({ prompt: "hi", cwd: auth.dir, bin: auth.bin }), error => error.code === "auth" && error.status === 401);

  const crash = await fakeAgy(`process.stderr.write("boom"); process.exit(2);`);
  await assert.rejects(runAntigravityPrompt({ prompt: "hi", cwd: crash.dir, bin: crash.bin }), error => error.code === "failed" && /boom/.test(error.message));

  const denied = await fakeAgy(`process.stderr.write("permission denied for run_command"); process.exit(1);`);
  await assert.rejects(runAntigravityPrompt({ prompt: "hi", cwd: denied.dir, bin: denied.bin }), error => error.code === "permission_denied" && error.status === 403);
  assert.equal(classifyAntigravityFailure("not logged in").code, "auth");
  const expiredError = classifyAntigravityFailure("Error: access token has expired (secret-tok-12345)");
  assert.equal(expiredError.code, "auth_expired");
  assert.equal(expiredError.status, 401);
  assert.equal(expiredError.message.includes("secret-tok-12345"), false);
});

test("cancel terminates the agy process group promptly", async () => {
  const { dir, bin } = await fakeAgy(`
const { spawn } = require("child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("fs").writeFileSync(require("path").join(dir, "pids.json"), JSON.stringify([process.pid, child.pid]));
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "${CID}", init: {} }) + "\\n");
setTimeout(() => {}, 60000);`);
  const controller = new AbortController();
  const began = Date.now();
  const running = runAntigravityPrompt({
    prompt: "hi",
    cwd: dir,
    bin,
    signal: controller.signal,
    onEvent: event => { if (event.type === "session") controller.abort(); }
  });
  await assert.rejects(running, error => error.code === "cancelled" && error.status === 499);
  assert.ok(Date.now() - began < 10_000);
  const pids = JSON.parse(await readFile(join(dir, "pids.json"), "utf8"));
  await new Promise(resolve => setTimeout(resolve, 200));
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test("working directories must resolve inside a registered workspace root", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-root-"));
  const nested = join(root, "nested");
  await writeFile(join(root, "file"), "x");
  await import("node:fs/promises").then(fs => fs.mkdir(nested));
  const outside = await mkdtemp(join(tmpdir(), "agy-outside-"));
  assert.equal(await validateWorkspaceCwd(nested, [root]), await realpath(nested));
  await assert.rejects(validateWorkspaceCwd(outside, [root]), error => error.code === "outside_workspace" && error.status === 403);
  await assert.rejects(validateWorkspaceCwd("relative/path", [root]), error => error.code === "invalid_cwd");
  await assert.rejects(validateWorkspaceCwd(`${nested}\0`, [root]), error => error.code === "invalid_cwd");
});

test("workspace access control rejects out-of-scope paths, symlinks, projects, and unapproved runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "agy-acl-root-"));
  const outside = await mkdtemp(join(tmpdir(), "agy-acl-out-"));
  const insideFile = join(root, "ok.txt");
  const outsideFile = join(outside, "secret.txt");
  await writeFile(insideFile, "ok");
  await writeFile(outsideFile, "secret");
  const link = join(root, "escape.txt");
  await symlink(outsideFile, link);

  assert.equal(await validateWorkspacePath(insideFile, [root]), await realpath(insideFile));
  assert.equal(
    await validateWorkspacePath(join(root, "new-dir", "future.txt"), [root], { allowMissing: true }),
    join(await realpath(root), "new-dir", "future.txt")
  );
  await assert.rejects(validateWorkspacePath(outsideFile, [root]), error => error.code === "outside_workspace" && error.status === 403);
  await assert.rejects(validateWorkspacePath(link, [root]), error => error.code === "outside_workspace" && error.status === 403);
  await assert.rejects(validateWorkspacePath("relative.txt", [root]), error => error.code === "invalid_path");
  await assert.rejects(validateWorkspacePath(`${insideFile}\0`, [root]), error => error.code === "invalid_path");

  assert.equal(assertAntigravityProjectAllowed("proj-a", ["proj-a", "proj-b"]), "proj-a");
  assert.throws(() => assertAntigravityProjectAllowed("proj-x", ["proj-a"]), error => error.code === "project_not_allowed" && error.status === 403);

  const adapter = createAntigravityAdapter({
    workspaceRoots: [root],
    allowedProjectIds: ["proj-a"],
    requireApproval: true
  });
  assert.equal(await adapter.resolvePath(insideFile), await realpath(insideFile));
  assert.throws(
    () => adapter.handleChat({ res: fakeResponse(), payload: { projectId: "proj-x", runId: RUN, prompt: "hi" }, cwd: root, approved: true }),
    error => error.code === "project_not_allowed" && error.status === 403
  );
  assert.throws(
    () => adapter.handleChat({ res: fakeResponse(), payload: { projectId: "proj-a", runId: RUN, prompt: "hi" }, cwd: root, approved: false }),
    error => error.code === "approval_required" && error.status === 403
  );
});

test("model and conversation parsers accept JSON and conservative text output, with local fallback", async () => {
  assert.deepEqual(parseAntigravityModels(JSON.stringify({ models: [{ id: "gemini-test-medium", name: "Gemini Test" }] })), [
    { id: "gemini-test-medium", label: "Gemini Test" }
  ]);
  assert.deepEqual(parseAntigravityModels("Available models\nGemini Test  gemini-test-medium\n"), [{ id: "gemini-test-medium", label: "Gemini Test" }]);
  assert.deepEqual(parseAntigravityConversations(JSON.stringify([{ conversation_id: CID, title: "Demo" }]))[0].id, CID);
  assert.equal(parseAntigravityConversations("not a parseable list"), null);

  const dir = await mkdtemp(join(tmpdir(), "agy-store-"));
  const store = createAntigravitySessionStore(join(dir, "sessions.json"));
  await store.remember({ id: CID, title: "Local demo", updatedAt: Date.now(), cwd: dir });
  const binScript = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
if (process.argv[2] === "models") { console.log("Gemini Test  gemini-test-medium"); process.exit(0); }
if (process.argv[2] === "conversations") { console.log("not a parseable list"); process.exit(0); }
process.exit(1);`);
  assert.deepEqual(await listAntigravityModels({ bin: binScript.bin }), [{ id: "gemini-test-medium", label: "Gemini Test" }]);
  assert.deepEqual((await listAntigravityConversations({ bin: binScript.bin, store }))[0].id, CID);
});

test("agent parser and capability-gated list handle JSON, text, and unsupported subcommands", async () => {
  assert.deepEqual(parseAntigravityAgents(JSON.stringify({ agents: [{ id: "coder", name: "Coder Agent" }] })), [
    { id: "coder", label: "Coder Agent" }
  ]);
  assert.deepEqual(parseAntigravityAgents('{"id":"reviewer","label":"Reviewer"}\n'), [
    { id: "reviewer", label: "Reviewer" }
  ]);
  assert.deepEqual(parseAntigravityAgents("Available agents\ncoder  Coder Agent\n"), [
    { id: "coder", label: "Coder Agent" }
  ]);

  const supported = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
if (process.argv[2] === "agents") { console.log(JSON.stringify({ agents: [{ id: "coder", name: "Coder Agent" }] })); process.exit(0); }
process.exit(1);`);
  assert.deepEqual(await listAntigravityAgents({ bin: supported.bin }), {
    supported: true,
    agents: [{ id: "coder", label: "Coder Agent" }],
    reason: null
  });

  const unsupported = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
if (process.argv[2] === "agents") { console.error("unknown command: agents"); process.exit(1); }
process.exit(1);`);
  assert.deepEqual(await listAntigravityAgents({ bin: unsupported.bin }), {
    supported: false,
    agents: [],
    reason: "unsupported"
  });

  const unauth = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
if (process.argv[2] === "agents") { console.error("401 unauthorized"); process.exit(1); }
process.exit(1);`);
  await assert.rejects(() => listAntigravityAgents({ bin: unauth.bin }), /not authenticated/i);
});


test("plugin list uses fixed argv, parses only structured rows, and otherwise keeps raw output", async () => {
  assert.deepEqual(parseAntigravityPlugins(JSON.stringify({ plugins: [{ name: "review-tools", version: "1.2.0", enabled: true }] })), [
    { name: "review-tools", version: "1.2.0", enabled: true }
  ]);
  assert.equal(parseAntigravityPlugins("Installed plugins\nreview-tools 1.2.0"), null);
  assert.equal(parseAntigravityPlugins('installed plugins\n{"name":"review-tools"}'), null, "mixed text/JSON is not treated as structured output");
  assert.deepEqual(parseAntigravityPlugins('{"plugins":[]}'), []);

  const fake = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); }
else if (process.argv[2] === "plugin" && process.argv[3] === "list") {
  require("fs").writeFileSync(require("path").join(dir, "plugin-argv.json"), JSON.stringify(process.argv.slice(2)));
  console.log("Installed plugins\\nreview-tools 1.2.0");
}
else process.exit(1);`);
  const plugins = await listAntigravityPlugins({ bin: fake.bin });
  assert.equal(plugins.raw, "Installed plugins\nreview-tools 1.2.0");
  assert.equal(plugins.entries, null);
  assert.deepEqual(JSON.parse(await readFile(join(fake.dir, "plugin-argv.json"), "utf8")), ["plugin", "list"]);
});

test("health reports authenticated, unauthenticated, or unknown conservatively", async () => {
  const ok = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
if (process.argv[2] === "models") { console.log("gemini-test-medium"); process.exit(0); }
if (process.argv[2] === "usage") { console.log("ok"); process.exit(0); }
process.exit(1);`);
  const health = await inspectAntigravity({ bin: ok.bin });
  assert.equal(health.installed, true);
  assert.equal(health.auth.state, "authenticated");

  const auth = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
console.error("401 unauthorized"); process.exit(1);`);
  assert.equal((await inspectAntigravity({ bin: auth.bin })).auth.state, "unauthenticated");

  const expired = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
console.error("Error: token expired Bearer super-secret-value"); process.exit(1);`);
  const expiredHealth = await inspectAntigravity({ bin: expired.bin });
  assert.equal(expiredHealth.auth.state, "expired");
  assert.equal(expiredHealth.auth.detail, undefined);
  assert.equal(JSON.stringify(expiredHealth).includes("super-secret-value"), false);

  const strange = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
console.error("unexpected subsystem failure"); process.exit(1);`);
  assert.equal((await inspectAntigravity({ bin: strange.bin })).auth.state, "unknown");

  const partial = await fakeAgy(`
if (process.argv[2] === "--version") { console.log("agy 1.0.0"); process.exit(0); }
if (process.argv[2] === "models") { console.log("gemini-test-medium"); process.exit(0); }
console.error("unexpected subsystem failure"); process.exit(1);`);
  assert.equal((await inspectAntigravity({ bin: partial.bin })).auth.state, "unknown");
});

function fakeResponse() {
  const res = new EventEmitter();
  Object.assign(res, {
    body: "", status: 0, headers: null, writableEnded: false, writableFinished: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    write(chunk) { this.body += chunk; },
    end() { this.writableEnded = true; this.writableFinished = true; this.emit("close"); }
  });
  return res;
}

test("chat handler streams NDJSON, redacts secrets, records audit metadata, and enforces concurrency", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-handler-"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: ANTIGRAVITY_DEFAULT_CONCURRENCY });
  const audit = createAntigravityAudit({ filePath: join(dir, "audit.jsonl") });
  const store = createAntigravitySessionStore(join(dir, "sessions.json"));
  process.env.GEMINI_API_KEY = "agy-secret-value";
  try {
    const res = fakeResponse();
    await handleAntigravityChatRequest({
      res,
      registry,
      audit,
      sessionStore: store,
      cwd: dir,
      payload: { prompt: "hi", runId: RUN },
      redact: value => value,
      run: async ({ onEvent }) => {
        onEvent({ type: "delta", text: "agy-secret-value" });
        return { text: "agy-secret-value", conversationId: CID };
      }
    });
    const events = res.body.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.type), ["start", "delta", "done"]);
    assert.equal(events[1].text, "[REDACTED]");
    assert.equal(events[2].text, "[REDACTED]");
    assert.equal((await store.list())[0].id, CID);
    await audit.flush();
    const auditLines = (await readFile(join(dir, "audit.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(auditLines.map(line => line.event), ["run.start", "run.finish"]);
    assert.equal("prompt" in auditLines[0], false);
    assert.equal(typeof auditLines[0].promptHash, "string");
  } finally {
    delete process.env.GEMINI_API_KEY;
  }

  let release;
  const firstRegistry = createAntigravityRunRegistry({ maxConcurrent: 1 });
  const first = handleAntigravityChatRequest({
    res: fakeResponse(), registry: firstRegistry, cwd: dir, payload: { prompt: "hi", runId: RUN },
    run: () => new Promise(resolve => { release = resolve; })
  });
  await assert.rejects(handleAntigravityChatRequest({
    res: fakeResponse(), registry: firstRegistry, cwd: dir, payload: { prompt: "hi", runId: "1b2f7c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b" },
    run: async () => ({ text: "", conversationId: null })
  }), error => error.code === "concurrency_limit" && error.status === 429);
  release({ text: "", conversationId: null });
  await first;
});

test("timeout terminates the agy process group and rejects with timeout error", async () => {
  const { dir, bin } = await fakeAgy(`
const { spawn } = require("child_process");
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("fs").writeFileSync(require("path").join(dir, "pids.json"), JSON.stringify([process.pid, child.pid]));
setTimeout(() => {}, 60000);`);
  await assert.rejects(
    runAntigravityPrompt({ prompt: "hi", cwd: dir, bin, maxRunMs: 150 }),
    error => error.code === "timeout" && error.status === 504
  );
  const pids = JSON.parse(await readFile(join(dir, "pids.json"), "utf8"));
  await new Promise(resolve => setTimeout(resolve, 200));
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test("run registry cancelAll aborts active runs and reaps tracked orphan processes", async () => {
  const { spawn } = await import("node:child_process");
  const registry = createAntigravityRunRegistry({ maxConcurrent: 2 });
  const controller = new AbortController();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: process.platform !== "win32",
    stdio: "ignore"
  });
  registry.begin(RUN, CID, controller);
  registry.trackProcess(RUN, child);
  assert.equal(registry.size, 1);
  assert.ok(registry.activePids.includes(child.pid));

  const cancelled = registry.cancelAll();
  assert.equal(cancelled, 1);
  assert.equal(controller.signal.aborted, true);

  await new Promise(resolve => child.once("close", resolve));
  assert.equal(registry.activePids.includes(child.pid), false);
  registry.end(RUN);
  assert.equal(registry.size, 0);
});

test("chat handler releases registry slot when response setup throws synchronously", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-leak-"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: 1 });
  const brokenRes = fakeResponse();
  brokenRes.writeHead = () => { throw new Error("socket closed"); };
  await handleAntigravityChatRequest({
    res: brokenRes,
    registry,
    cwd: dir,
    payload: { prompt: "hi", runId: RUN },
    run: async () => ({ text: "unused", conversationId: null })
  });
  assert.equal(registry.size, 0);
  const events = brokenRes.body.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.at(-1).type, "error");
});

test("session ownership is recorded and enforced across list, resume, cancel, delete, and transfer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-owner-"));
  const store = createAntigravitySessionStore(join(dir, "sessions.json"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: 2 });
  const audit = createAntigravityAudit({ filePath: join(dir, "audit.jsonl") });

  // Create session as alice
  await handleAntigravityChatRequest({
    res: fakeResponse(),
    registry,
    audit,
    sessionStore: store,
    cwd: dir,
    actor: "alice",
    payload: { prompt: "start", runId: RUN },
    run: async () => ({ text: "ok", conversationId: CID })
  });

  // List filters by owner and workspace
  assert.equal((await store.list({ owner: "alice", workspace: dir })).length, 1);
  assert.equal((await store.list({ owner: "bob" })).length, 0);
  assert.equal((await store.list({ owner: "alice", workspace: "/other" })).length, 0);

  // Resume/send by another user is rejected
  await assert.rejects(handleAntigravityChatRequest({
    res: fakeResponse(),
    registry,
    sessionStore: store,
    cwd: dir,
    actor: "bob",
    payload: { prompt: "hijack", runId: "2b2f7c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b", conversationId: CID },
    run: async () => ({ text: "nope", conversationId: CID })
  }), error => error.code === "forbidden_owner" && error.status === 403);

  // Cancel by another user is rejected; owner can cancel
  const controller = new AbortController();
  const activeRunId = "3b2f7c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b";
  registry.begin(activeRunId, CID, controller, { owner: "alice", workspace: dir });
  assert.throws(() => registry.cancel(activeRunId, { owner: "bob" }), error => error.code === "forbidden_owner" && error.status === 403);
  assert.throws(() => registry.cancel(activeRunId, { owner: null }), error => error.code === "forbidden_owner" && error.status === 403);
  assert.equal(registry.cancel(activeRunId, { owner: "alice" }), true);
  assert.equal(controller.signal.aborted, true);
  registry.end(activeRunId);

  // Transfer requires explicit approval and current owner
  await assert.rejects(
    store.transferOwnership(CID, { fromActor: "alice", toOwner: "bob", approved: false }),
    error => error.code === "ownership_transfer_approval_required" && error.status === 403
  );
  await assert.rejects(
    store.transferOwnership(CID, { fromActor: "bob", toOwner: "carol", approved: true }),
    error => error.code === "forbidden_owner" && error.status === 403
  );
  const transferred = await store.transferOwnership(CID, { fromActor: "alice", toOwner: "bob", approved: true });
  assert.equal(transferred.owner, "bob");

  // Previous owner can no longer delete; new owner can delete
  await assert.rejects(store.remove(CID, "alice"), error => error.code === "forbidden_owner" && error.status === 403);
  assert.equal(await store.remove(CID, "bob"), true);
  assert.equal(await store.get(CID), null);

  // Audit records owner and workspace
  await audit.flush();
  const auditLines = (await readFile(join(dir, "audit.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(auditLines[0].owner, "alice");
  assert.equal(auditLines[0].workspace, dir);
});

test("timeout escalates to SIGKILL when SIGTERM is ignored and leaves no orphan process", async () => {
  const { dir, bin } = await fakeAgy(`
const { spawn } = require("child_process");
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)"], { stdio: "ignore" });
require("fs").writeFileSync(require("path").join(dir, "pids.json"), JSON.stringify([process.pid, child.pid]));
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "${CID}", init: {} }) + "\\n");
setTimeout(() => {}, 60000);`);
  const began = Date.now();
  await assert.rejects(
    runAntigravityPrompt({ prompt: "hi", cwd: dir, bin, maxRunMs: 120, killGraceMs: 150 }),
    error => error.code === "timeout" && error.status === 504
  );
  assert.ok(Date.now() - began < 5_000);
  const pids = JSON.parse(await readFile(join(dir, "pids.json"), "utf8"));
  await new Promise(resolve => setTimeout(resolve, 150));
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test("runAntigravityPrompt reports signal-terminated abnormal exit", async () => {
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.resume = () => {};
    child.stdout.pause = () => {};
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {};
    setImmediate(() => child.emit("close", null, "SIGKILL"));
    return child;
  };
  await assert.rejects(
    runAntigravityPrompt({ prompt: "hi", cwd: tmpdir(), spawnImpl: fakeSpawn }),
    error => error.code === "failed" && /SIGKILL/.test(error.message)
  );
});

test("run registry tracks stopping state and cancelAndWait waits for end()", async () => {
  const registry = createAntigravityRunRegistry({ maxConcurrent: 1 });
  const controller = new AbortController();
  registry.begin(RUN, CID, controller);
  assert.equal(registry.get(RUN).state, "running");

  let resolved = false;
  const waiting = registry.cancelAndWait(RUN).then(ok => {
    resolved = true;
    return ok;
  });
  assert.equal(controller.signal.aborted, true);
  assert.equal(registry.get(RUN).state, "stopping");
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(resolved, false);

  registry.end(RUN);
  assert.equal(await waiting, true);
  assert.equal(registry.get(RUN), null);
  assert.equal(registry.size, 0);
  assert.equal(await registry.cancelAndWait(RUN), false);
});

test("protocol contract enforces prompt limit, deduplicates tool events, and parses result errors", () => {
  assert.throws(
    () => antigravityArgs("x".repeat(ANTIGRAVITY_PROMPT_LIMIT + 1)),
    error => error.code === "prompt_too_long" && error.status === 400
  );
  const parser = createAntigravityStreamParser();
  const events = [
    JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: CID, step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file" } }),
    JSON.stringify({ event: "result", result: { conversation_id: CID, status: "ERROR", error: "boom" } })
  ].flatMap(line => parser.push(line));
  assert.deepEqual(events.filter(event => event.type === "tool"), [{ type: "tool", name: "read_file" }]);
  assert.equal(parser.finish().result.isError, true);
  assert.equal(parser.finish().result.error, "boom");
  assert.equal(isAntigravityRunId(RUN), true);
  assert.equal(isAntigravityRunId("not-a-uuid"), false);
  assert.equal(isAntigravityConversationId(CID), true);
  assert.equal(isAntigravityConversationId("--flag"), false);
});

test("run registry isolates concurrent SSE/NDJSON streams and enforces per-conversation busy lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-iso-"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: 2 });
  const runA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const runB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const resA = fakeResponse();
  const resB = fakeResponse();
  let releaseA;
  let releaseB;
  const startedA = new Promise(resolve => {
    var _r = resolve;
    globalThis.__agyStartA = _r;
  });
  const startedB = new Promise(resolve => {
    var _r = resolve;
    globalThis.__agyStartB = _r;
  });

  const pA = handleAntigravityChatRequest({
    res: resA, registry, cwd: dir, payload: { prompt: "a", runId: runA, conversationId: CID },
    run: ({ onEvent }) => new Promise(resolve => {
      onEvent({ type: "delta", text: "from-A" });
      releaseA = resolve;
      globalThis.__agyStartA();
    })
  });
  await startedA;
  await assert.rejects(
    handleAntigravityChatRequest({
      res: fakeResponse(), registry, cwd: dir, payload: { prompt: "dup", runId: runB, conversationId: CID },
      run: async () => ({ text: "", conversationId: CID })
    }),
    error => error.code === "busy" && error.status === 409
  );
  const pB = handleAntigravityChatRequest({
    res: resB, registry, cwd: dir, payload: { prompt: "b", runId: runB },
    run: ({ onEvent }) => new Promise(resolve => {
      onEvent({ type: "delta", text: "from-B" });
      releaseB = resolve;
      globalThis.__agyStartB();
    })
  });
  await startedB;
  assert.equal(registry.size, 2);
  releaseA({ text: "from-A", conversationId: CID });
  releaseB({ text: "from-B", conversationId: null });
  await Promise.all([pA, pB]);
  delete globalThis.__agyStartA;
  delete globalThis.__agyStartB;
  assert.equal(registry.size, 0);
  assert.match(resA.body, /from-A/);
  assert.doesNotMatch(resA.body, /from-B/);
  assert.match(resB.body, /from-B/);
  assert.doesNotMatch(resB.body, /from-A/);
});

test("already-aborted signal rejects without spawning and client disconnect aborts active run", async () => {
  const controller = new AbortController();
  controller.abort();
  let spawned = false;
  await assert.rejects(
    runAntigravityPrompt({
      prompt: "hi",
      cwd: tmpdir(),
      signal: controller.signal,
      spawnImpl: () => { spawned = true; throw new Error("should not spawn"); }
    }),
    error => error.code === "cancelled" && error.status === 499
  );
  assert.equal(spawned, false);

  const dir = await mkdtemp(join(tmpdir(), "agy-disc-"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: 1 });
  const res = fakeResponse();
  let aborted = false;
  let notifyStarted;
  const started = new Promise(resolve => { notifyStarted = resolve; });
  const runPromise = handleAntigravityChatRequest({
    res,
    registry,
    cwd: dir,
    payload: { prompt: "hi", runId: RUN },
    run: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
      notifyStarted();
    })
  });
  await started;
  res.emit("close");
  await runPromise;
  assert.equal(aborted, true);
  assert.equal(registry.size, 0);
});

test("secret helpers filter short values and public errors mask internal failures", () => {
  const secrets = antigravitySecretsFromEnv({
    GEMINI_API_KEY: "gemini-secret-1234",
    GOOGLE_API_KEY: "google-secret-5678",
    GITHUB_TOKEN: "ghp-should-not-be-included"
  });
  assert.deepEqual(secrets, ["gemini-secret-1234", "google-secret-5678"]);
  assert.deepEqual(antigravitySecretsFromEnv({ GEMINI_API_KEY: "short" }), []);
  assert.deepEqual(publicAntigravityError(new Error("internal stack trace")), {
    status: 500,
    error: "Antigravity CLI operation failed",
    code: "failed"
  });
});

test("model selection validates against dynamic inventory for empty list, fetch failure, model change, and unsupported model", async () => {
  // Legacy parser compatibility across JSON, NDJSON, text table, bullet list, and empty output.
  assert.deepEqual(parseAntigravityModels(""), []);
  assert.deepEqual(parseAntigravityModels("   \n\t  "), []);
  assert.deepEqual(
    parseAntigravityModels('{"id":"gemini-a-low","label":"A"}\n{"id":"gemini-b-high","label":"B"}\n'),
    [{ id: "gemini-a-low", label: "A" }, { id: "gemini-b-high", label: "B" }]
  );
  assert.deepEqual(
    parseAntigravityModels("- Gemini Bullet  gemini-bullet-1\n"),
    [{ id: "gemini-bullet-1", label: "Gemini Bullet" }]
  );

  // Empty/null selection returns null without fetching models.
  let fetchCount = 0;
  assert.equal(await resolveAntigravityModelSelection(null, { listModels: async () => { fetchCount += 1; return []; } }), null);
  assert.equal(await resolveAntigravityModelSelection("", { listModels: async () => { fetchCount += 1; return []; } }), null);
  assert.equal(fetchCount, 0);

  // Malformed model string fails with invalid_model.
  assert.throws(() => validateAntigravityModelSelection("--bad", [{ id: "gemini-a-low" }]), error => error.code === "invalid_model" && error.status === 400);

  // Empty available model list fails with no_models_available (503).
  assert.throws(() => validateAntigravityModelSelection("gemini-a-low", []), error => error.code === "no_models_available" && error.status === 503);
  await assert.rejects(
    resolveAntigravityModelSelection("gemini-a-low", { listModels: async () => [] }),
    error => error.code === "no_models_available" && error.status === 503
  );

  // Unsupported model fails with unsupported_model (400).
  assert.throws(
    () => validateAntigravityModelSelection("gemini-unsupported", [{ id: "gemini-a-low" }]),
    error => error.code === "unsupported_model" && error.status === 400
  );

  // Fetch failure wraps unexpected errors as model_list_failed (502).
  await assert.rejects(
    resolveAntigravityModelSelection("gemini-a-low", { listModels: async () => { throw new Error("network down"); } }),
    error => error.code === "model_list_failed" && error.status === 502
  );

  // Dynamic model change: a previously valid model becomes unsupported when inventory changes.
  let inventory = [{ id: "gemini-v1", label: "V1" }];
  const listModels = async () => inventory;
  assert.equal(await resolveAntigravityModelSelection("gemini-v1", { listModels }), "gemini-v1");
  inventory = [{ id: "gemini-v2", label: "V2" }];
  await assert.rejects(
    resolveAntigravityModelSelection("gemini-v1", { listModels }),
    error => error.code === "unsupported_model" && error.status === 400
  );
  assert.equal(await resolveAntigravityModelSelection("gemini-v2", { listModels }), "gemini-v2");

  // Chat handler rejects unsupported model before acquiring a concurrency slot.
  const dir = await mkdtemp(join(tmpdir(), "agy-model-chat-"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: 1 });
  await assert.rejects(
    handleAntigravityChatRequest({
      res: fakeResponse(),
      registry,
      cwd: dir,
      payload: { prompt: "hi", runId: RUN, model: "gemini-v1" },
      listModels,
      run: async () => ({ text: "should not run", conversationId: null })
    }),
    error => error.code === "unsupported_model" && error.status === 400
  );
  assert.equal(registry.size, 0);
});
test("session store enforces restart resume, owner authorization, retention expiry, and deletion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agy-history-"));
  const file = join(dir, "sessions.json");
  let clock = 1_000_000;
  const store = createAntigravitySessionStore(file, { retentionMs: 10_000, now: () => clock });
  await store.remember({
    id: CID,
    title: "Owner session",
    updatedAt: clock,
    cwd: dir,
    ownerId: "user-a",
    osSessionId: "os-hist-1"
  });

  // Simulate process restart with a fresh store instance.
  const restarted = createAntigravitySessionStore(file, { retentionMs: 10_000, now: () => clock });
  const resumed = await restarted.get(CID, { ownerId: "user-a" });
  assert.equal(resumed.id, CID);
  assert.equal(resumed.ownerId, "user-a");
  assert.equal(resumed.osSessionId, "os-hist-1");

  // Other users are denied access on get, list, remember, delete, and chat resume.
  assert.equal((await restarted.list({ ownerId: "user-b" })).length, 0);
  await assert.rejects(restarted.get(CID, { ownerId: "user-b" }), error => error.code === "forbidden" && error.status === 403);
  await assert.rejects(restarted.delete(CID, { ownerId: "user-b" }), error => error.code === "forbidden" && error.status === 403);
  await assert.rejects(restarted.remember({ id: CID, ownerId: "user-b", updatedAt: clock }), error => error.code === "forbidden" && error.status === 403);
  await assert.rejects(handleAntigravityChatRequest({
    res: fakeResponse(),
    registry: createAntigravityRunRegistry(),
    sessionStore: restarted,
    cwd: dir,
    ownerId: "user-b",
    payload: { prompt: "hi", runId: RUN, conversationId: CID },
    run: async () => ({ text: "nope", conversationId: CID })
  }), error => error.code === "forbidden" && error.status === 403);

  // Owner can resume and delete.
  const ownerRes = fakeResponse();
  await handleAntigravityChatRequest({
    res: ownerRes,
    registry: createAntigravityRunRegistry(),
    sessionStore: restarted,
    cwd: dir,
    ownerId: "user-a",
    payload: { prompt: "resume", runId: RUN, conversationId: CID },
    run: async () => ({ text: "resumed", conversationId: CID })
  });
  assert.equal(JSON.parse(ownerRes.body.trim().split("\n").at(-1)).type, "done");
  assert.equal(await restarted.delete(CID, { ownerId: "user-a" }), true);
  assert.equal(await restarted.delete(CID, { ownerId: "user-a" }), false);
  assert.equal(await restarted.get(CID, { ownerId: "user-a" }), null);

  // Retention expires stale sessions.
  await restarted.remember({ id: CID, title: "Expiring", updatedAt: clock, ownerId: "user-a" });
  clock += 20_000;
  assert.equal(await restarted.prune(), 1);
  assert.equal((await restarted.list({ ownerId: "user-a" })).length, 0);
});

test("execution options disable modes that conflict with approval policy and reject unsupported or conflicting values", async () => {
  assert.deepEqual(ANTIGRAVITY_MODES, ["accept-edits", "auto", "plan"]);
  assert.deepEqual(ANTIGRAVITY_EFFORTS, ["low", "medium", "high", "xhigh", "max"]);

  const defaultOpts = listAntigravityExecutionOptions();
  assert.equal(defaultOpts.modes.every(item => item.enabled), true);
  assert.equal(defaultOpts.efforts.every(item => item.enabled), true);

  const requireApproval = listAntigravityExecutionOptions({ approvalPolicy: "require-approval" });
  assert.equal(requireApproval.modes.find(item => item.value === "auto").enabled, false);
  assert.equal(requireApproval.modes.find(item => item.value === "accept-edits").enabled, true);
  assert.equal(requireApproval.modes.find(item => item.value === "plan").enabled, true);

  const readOnly = listAntigravityExecutionOptions({ approvalPolicy: "read-only" });
  assert.equal(readOnly.modes.find(item => item.value === "auto").enabled, false);
  assert.equal(readOnly.modes.find(item => item.value === "accept-edits").enabled, false);
  assert.equal(readOnly.modes.find(item => item.value === "plan").enabled, true);

  assert.throws(() => listAntigravityExecutionOptions({ approvalPolicy: "bypass" }), error => error.code === "invalid_approval_policy");
  assert.throws(
    () => antigravityArgs("hi", { mode: "auto", approvalPolicy: "require-approval" }),
    error => error.code === "mode_policy_conflict" && error.status === 403
  );
  assert.throws(
    () => antigravityArgs("hi", { mode: "accept-edits", approvalPolicy: "read-only" }),
    error => error.code === "mode_policy_conflict" && error.status === 403
  );

  const dir = await mkdtemp(join(tmpdir(), "agy-mode-"));
  const registry = createAntigravityRunRegistry({ maxConcurrent: ANTIGRAVITY_DEFAULT_CONCURRENCY });
  const seen = [];
  await handleAntigravityChatRequest({
    res: fakeResponse(),
    registry,
    cwd: dir,
    payload: { prompt: "first", runId: RUN, mode: "plan", effort: "low" },
    run: async args => { seen.push({ mode: args.mode, effort: args.effort }); return { text: "ok", conversationId: null }; }
  });
  await handleAntigravityChatRequest({
    res: fakeResponse(),
    registry,
    cwd: dir,
    payload: { prompt: "second", runId: "2b2f7c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b", mode: "accept-edits", effort: "xhigh" },
    run: async args => { seen.push({ mode: args.mode, effort: args.effort }); return { text: "ok", conversationId: null }; }
  });
  assert.deepEqual(seen, [
    { mode: "plan", effort: "low" },
    { mode: "accept-edits", effort: "xhigh" }
  ]);
  await assert.rejects(
    handleAntigravityChatRequest({
      res: fakeResponse(),
      registry,
      cwd: dir,
      payload: { prompt: "blocked", runId: "3b2f7c1e-2a4d-4e6f-8a1b-3c5d7e9f1a2b", mode: "auto", approvalPolicy: "manual" },
      run: async () => ({ text: "nope", conversationId: null })
    }),
    error => error.code === "mode_policy_conflict" && error.status === 403
  );
});
