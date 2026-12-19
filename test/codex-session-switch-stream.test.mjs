import test from "node:test";
import assert from "node:assert/strict";
import * as i18nCore from "../src/i18n-core.mjs";
import { readFile } from "node:fs/promises";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import * as execution from "../src/execution-state.mjs";
import * as pluginMetadata from "../src/codex-plugin-metadata.mjs";
import * as reasoning from "../src/codex-reasoning.mjs";
import * as reconnect from "../src/reconnect-policy.mjs";
import * as markdown from "../src/chat-markdown.mjs";
import * as sendError from "../src/codex-send-error.mjs";
import * as chatDraft from "../src/chat-draft.mjs";
import * as transcriptActions from "../src/chat-transcript-actions.mjs";
import { loadPureTypeScript } from "./helpers/ts-pure-modules.mjs";

const source = await readFile(new URL("../src/codex.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
const modules = new Map(await Promise.all(ts.preProcessFile(source).importedFiles
  .filter(({ fileName }) => fileName.endsWith(".mjs"))
  .map(async ({ fileName }) => [fileName, await import(new URL("../src/" + fileName.slice(2), import.meta.url))])));
modules.set("./codex/presentation", await loadPureTypeScript("codex/presentation.ts"));
modules.set("./codex/icons", await loadPureTypeScript("codex/icons.ts"));
modules.set("./app-registry", await loadPureTypeScript("app-registry.ts"));
const settle = () => new Promise(resolve => setImmediate(resolve));
const settleAll = async (rounds = 8) => {
  for (let index = 0; index < rounds; index += 1) await settle();
};

const threadA = { id: "thread-a", name: "Thread A", cwd: "/workspace/project" };
const threadB = { id: "thread-b", name: "Thread B", cwd: "/workspace/project" };

async function harness(t) {
  const dom = new JSDOM('<!doctype html><main id="root"></main>', {
    url: "https://devmoter.example/?surface=codex",
    runScripts: "outside-only"
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  const deferredResumes = new Map();
  const requests = [];
  let eventSource;
  let deferResume = false;
  window.matchMedia = () => ({ matches: false, addEventListener() {} });
  window.requestAnimationFrame = callback => { callback(); return 1; };
  window.confirm = () => true;
  window.localStorage.setItem("opencode-pocket-codex-thread", threadA.id);
  window.EventSource = class {
    listeners = new Map();
    constructor() { eventSource = this; }
    addEventListener(name, listener) { this.listeners.set(name, listener); }
    close() {}
    emit(name, data) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
  };

  const ok = result => ({ ok: true, status: 200, json: async () => result });
  const okRpc = result => ok({ result });
  const threadRead = threadId => okRpc({ thread: {
    id: threadId,
    status: { type: "idle" },
    turns: [{
      id: `${threadId}-turn`,
      status: "completed",
      items: [
        { type: "userMessage", content: [{ type: "text", text: `prompt ${threadId}` }] },
        { type: "agentMessage", text: `saved answer ${threadId}` }
      ]
    }]
  } });

  window.fetch = (input, init = {}) => {
    const path = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    requests.push({ path, body });
    if (path === "/api/projects") return Promise.resolve(ok({ projects: [] }));
    if (path !== "/api/codex/rpc") return Promise.resolve(ok({}));
    const { method, params } = body;
    if (method === "model/list") return Promise.resolve(okRpc({ models: [] }));
    if (method === "thread/list") return Promise.resolve(okRpc({ data: [threadA, threadB] }));
    if (method === "thread/resume") {
      if (!deferResume) return Promise.resolve(okRpc({}));
      const threadId = String(params?.threadId || "");
      return new Promise(resolve => {
        const pending = deferredResumes.get(threadId) || [];
        pending.push(value => resolve(okRpc(value ?? {})));
        deferredResumes.set(threadId, pending);
      });
    }
    if (method === "thread/read") return Promise.resolve(threadRead(String(params?.threadId || threadA.id)));
    if (method === "thread/start") return Promise.resolve(okRpc({ thread: { id: "thread-new", name: null, cwd: "/workspace/project" } }));
    return Promise.resolve(okRpc({}));
  };
  t.after(() => {
    for (const pending of deferredResumes.values()) pending.forEach(resolve => resolve({}));
    deferredResumes.clear();
  });

  window.exports = {};
  window.Function("require", "exports", compiled)(name => {
    if (modules.has(name)) return modules.get(name);
    if (name === "./i18n") return { speechRecognitionLanguage: () => "en-US", ...i18nCore };
    if (name === "./dev-workflows-ui") return { createDevWorkflowPanel: () => ({ show: async () => {} }) };
    if (name === "./mcp-result") return { isMcpToolItem: () => false, mcpToolSummary: () => ({}), normalizeStructuredMcpResult: value => ({ value, rawText: "", truncated: false }) };
    if (name === "./bounded-transcript") return { enforceTranscriptLimit() {} };
    if (name === "./codex-plugin-metadata.mjs") return pluginMetadata;
    if (name === "./execution-state.mjs") return execution;
    if (name === "./codex-reasoning.mjs") return reasoning;
    if (name === "./reconnect-policy.mjs") return reconnect;
    if (name === "./chat-markdown.mjs") return markdown;
    if (name === "./chat-draft.mjs") return chatDraft;
    if (name === "./chat-transcript-actions.mjs") return transcriptActions;
    if (name === "./codex-send-error.mjs") return sendError;
    if (name === "./wake-lock") return { setWakeLockExecutionActive() {} };
    if (name === "./safety-client") return { runPreExecutionGuard: async () => ({ decision: "allow" }), guardMessage: () => "", continueAgentRun: async () => {}, loopMessage: () => "", matchRememberedPermission: async () => ({ matched: false }), recordAgentAction: async () => null, rememberPermission: async () => {}, scanCommand: async () => ({ dangerous: false }) };
    if (name.endsWith(".css")) return {};
    throw new Error(`Unexpected module: ${name}`);
  }, window.exports);

  const controller = window.exports.mountCodexRemote(document.querySelector("#root"));
  controller.setOnline(true);
  await settleAll(12);
  assert.equal(document.querySelector("#cxTitle").textContent, "Thread A");
  assert.match(document.querySelector("#cxTranscript").textContent, /saved answer thread-a/);
  deferResume = true;

  return {
    document,
    window,
    requests,
    clickThread(id) {
      const label = id === threadA.id ? "Thread A" : "Thread B";
      const row = [...document.querySelectorAll(".cx-thread-row")].find(button => button.textContent.includes(label));
      assert.ok(row, `thread row for ${id}`);
      row.click();
    },
    resolveResume(id) {
      const pending = deferredResumes.get(id) || [];
      assert.ok(pending.length, `expected a pending resume for ${id}`);
      deferredResumes.set(id, []);
      pending.forEach(resolve => resolve({}));
    },
    emitNotification(method, params) {
      eventSource.emit("notification", { method, params });
    }
  };
}

test("a delayed Codex agent delta from the previous thread cannot render in the newly selected thread", async t => {
  const ui = await harness(t);
  ui.clickThread(threadB.id);
  ui.resolveResume(threadB.id);
  await settleAll();
  const transcript = () => ui.document.querySelector("#cxTranscript").textContent;
  assert.match(transcript(), /saved answer thread-b/);

  ui.emitNotification("item/agentMessage/delta", { threadId: threadA.id, turnId: "turn-a", delta: "STALE_A_DELTA" });
  assert.doesNotMatch(transcript(), /STALE_A_DELTA/);

  ui.emitNotification("item/agentMessage/delta", { threadId: threadB.id, turnId: "turn-b", delta: "LIVE_B_DELTA" });
  assert.match(transcript(), /LIVE_B_DELTA/);
});

test("an out-of-order Codex thread/resume response cannot override the user's latest selection", async t => {
  const ui = await harness(t);
  ui.clickThread(threadB.id);
  ui.clickThread(threadA.id);

  // A was selected last and finishes first. The earlier B resume then finishes
  // late; it is stale and must not reselect B behind the user's back.
  ui.resolveResume(threadA.id);
  await settleAll();
  ui.resolveResume(threadB.id);
  await settleAll();

  assert.equal(ui.document.querySelector("#cxTitle").textContent, "Thread A");
  assert.match(ui.document.querySelector("#cxTranscript").textContent, /saved answer thread-a/);
  assert.doesNotMatch(ui.document.querySelector("#cxTranscript").textContent, /saved answer thread-b/);
});

test("a new chat supersedes a Codex thread selection whose resume is still in flight", async t => {
  const ui = await harness(t);
  ui.clickThread(threadB.id);
  ui.window.document.querySelector("#cxNewChatTop").click();
  await settleAll();

  // The resume for B finishes only after the new chat already opened; applying
  // it would reopen B behind the user's back and mix its history into the new chat.
  ui.resolveResume(threadB.id);
  await settleAll();

  assert.notEqual(ui.document.querySelector("#cxTitle").textContent, "Thread B");
  assert.doesNotMatch(ui.document.querySelector("#cxTranscript").textContent, /saved answer thread-b/);
});

test("delayed Codex events from a previous turn cannot mutate the active turn", async t => {
  const ui = await harness(t);
  const transcript = () => ui.document.querySelector("#cxTranscript").textContent;

  ui.emitNotification("turn/started", { threadId: threadA.id, turnId: "turn-2" });
  ui.emitNotification("item/agentMessage/delta", { threadId: threadA.id, turnId: "turn-1", delta: "STALE_TURN_DELTA" });
  assert.doesNotMatch(transcript(), /STALE_TURN_DELTA/);

  ui.emitNotification("turn/completed", { threadId: threadA.id, turnId: "turn-1", turn: { id: "turn-1", status: "completed" } });
  ui.emitNotification("item/agentMessage/delta", { threadId: threadA.id, turnId: "turn-2", delta: "LIVE_TURN_2_DELTA" });
  assert.match(transcript(), /LIVE_TURN_2_DELTA/);
});
