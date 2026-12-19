import test from "node:test";
import assert from "node:assert/strict";
import * as i18nCore from "../src/i18n-core.mjs";
import { readFile } from "node:fs/promises";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import * as execution from "../src/execution-state.mjs";
import * as events from "../src/opencode-event-compat.mjs";
import * as sessions from "../src/session-tools.mjs";
import * as pricing from "../src/model-pricing.mjs";
import * as reconnect from "../src/reconnect-policy.mjs";
import * as latestRequest from "../src/latest-request.mjs";
import * as turnState from "../src/opencode-turn-state.mjs";
import * as sendOperation from "../src/opencode-send-operation.mjs";
import * as reconnectAfterSync from "../src/reconnect-after-sync.mjs";
import * as sessionList from "../src/opencode-session-list.mjs";
import * as eventRecovery from "../src/event-recovery.mjs";
import * as fetchTimeout from "../src/fetch-with-timeout.mjs";
import * as providerCatalog from "../src/opencode-provider-catalog.mjs";
import * as sessionTitle from "../src/opencode-session-title.mjs";
import * as modelLabel from "../src/opencode-model-label.mjs";
import * as attachmentBatch from "../src/attachment-batch.mjs";
import { renderChatMarkdown } from "../src/chat-markdown.mjs";
import * as chatDraft from "../src/chat-draft.mjs";
import * as transcriptActions from "../src/chat-transcript-actions.mjs";
import * as chatHistoryTrigger from "../src/chat-history-trigger.mjs";
import { loadPureTypeScript } from "./helpers/ts-pure-modules.mjs";

const compile = source => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
const compiled = compile(await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8"));
const compiledBounds = compile(await readFile(new URL("../src/bounded-transcript.ts", import.meta.url), "utf8"));
const settle = () => new Promise(resolve => setImmediate(resolve));
const settleAll = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await settle();
};
const json = payload => new Response(JSON.stringify(payload), {
  headers: { "content-type": "application/json" }
});

const sessionA = { id: "session-a", title: "Session A", agent: "build" };
const sessionB = { id: "session-b", title: "Session B", agent: "build" };
const user = (id, text) => ({ type: "user", id, text });
const assistant = (id, text) => ({ type: "assistant", id, content: [{ type: "text", text }] });

async function harness(t) {
  const dom = new JSDOM('<!doctype html><main id="root"></main>', {
    url: "https://devmoter.example/chat", runScripts: "outside-only"
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const root = window.document.querySelector("#root");
  const timers = new Map();
  const contextRequests = new Map();
  let timerId = 0;
  let source;
  window.Headers = Headers;
  window.requestAnimationFrame = callback => { callback(); return 1; };
  window.setTimeout = (callback, delay) => {
    timers.set(++timerId, { callback, delay });
    return timerId;
  };
  window.clearTimeout = id => timers.delete(id);
  window.localStorage.setItem("opencode-pocket-opencode-session", sessionA.id);
  window.EventSource = class extends window.EventTarget {
    constructor() { super(); source = this; }
    close() {}
  };
  window.fetch = (input, init = {}) => {
    const url = new URL(String(input), window.location.href);
    const path = url.pathname;
    const contextMatch = path.match(/^\/api\/opencode\/session\/([^/]+)\/context$/);
    if (contextMatch) {
      const sessionId = decodeURIComponent(contextMatch[1]);
      return new Promise(resolve => {
        const pending = contextRequests.get(sessionId) || [];
        pending.push({ resolve: payload => resolve(json(payload)) });
        contextRequests.set(sessionId, pending);
      });
    }
    let payload = [];
    if (path === "/api/opencode/location") payload = { directory: "/workspace/project" };
    else if (path === "/api/opencode/pocket/providers") payload = { all: [], connected: [] };
    else if (path === "/api/opencode/agent") payload = [{ id: "build" }, { id: "plan" }];
    else if (path === "/api/opencode/session" && !init.method) payload = [sessionA, sessionB];
    else if (path === "/api/opencode/session/active") payload = {};
    else if (path.endsWith("/permission") || path.endsWith("/question")) payload = [];
    else if (path === "/api/user-automation/slash") payload = { commands: [] };
    return Promise.resolve(json(payload));
  };

  const evaluate = (code, require) => {
    const exports = {};
    window.Function("require", "exports", code)(require, exports);
    return exports;
  };
  const bounds = evaluate(compiledBounds, name => {
    if (name === "./i18n") return i18nCore;
    throw new Error("Unexpected bounds import");
  });
  const modules = {
    "./execution-state.mjs": execution,
    "./opencode-event-compat.mjs": events,
    "./session-tools.mjs": sessions,
    "./model-pricing.mjs": pricing,
    "./reconnect-policy.mjs": reconnect,
    "./latest-request.mjs": latestRequest,
    "./opencode-turn-state.mjs": turnState,
    "./opencode-send-operation.mjs": sendOperation,
    "./reconnect-after-sync.mjs": reconnectAfterSync,
    "./opencode-session-list.mjs": sessionList,
    "./event-recovery.mjs": eventRecovery,
    "./fetch-with-timeout.mjs": fetchTimeout,
    "./opencode-provider-catalog.mjs": providerCatalog,
    "./opencode-session-title.mjs": sessionTitle,
    "./opencode-model-label.mjs": modelLabel,
    "./attachment-batch.mjs": attachmentBatch,
    "./chat-markdown.mjs": { renderChatMarkdown },
    "./chat-draft.mjs": chatDraft,
    "./chat-transcript-actions.mjs": transcriptActions,
    "./chat-history-trigger.mjs": chatHistoryTrigger,
    "./bounded-transcript": bounds,
    "./opencode-chat.css": {},
    "./i18n": { speechRecognitionLanguage: () => "en-US", ...i18nCore },
    "./wake-lock": { setWakeLockExecutionActive() {}, wakeLockEnabled: () => false, wakeLockSupported: () => false },
    "./safety-client": {},
    "./opencode/status": await loadPureTypeScript("opencode/status.ts"),
    "./opencode/tools": await loadPureTypeScript("opencode/tools.ts")
  };
  const { mountOpenCodeRemote } = evaluate(compiled, name => {
    assert.ok(Object.hasOwn(modules, name), `unexpected module: ${name}`);
    return modules[name];
  });
  const controller = mountOpenCodeRemote(root);
  controller.setOnline(true);
  await settleAll();
  t.after(() => {
    for (const pending of contextRequests.values()) {
      for (const request of pending) request.resolve([]);
    }
    contextRequests.clear();
  });

  const api = {
    root,
    window,
    emit(type, properties) {
      source.onmessage({ data: JSON.stringify({ type, properties }) });
    },
    clickSession(id) {
      const row = [...root.querySelectorAll(".ocx-session-row")]
        .find(button => button.textContent.includes(id === sessionA.id ? "Session A" : "Session B"));
      assert.ok(row, `session row for ${id}`);
      row.click();
    },
    pendingContexts(id) {
      return contextRequests.get(id) || [];
    },
    resolveContexts(id, payload) {
      const pending = contextRequests.get(id) || [];
      assert.ok(pending.length, `expected a pending context request for ${id}`);
      contextRequests.set(id, []);
      for (const request of pending) request.resolve(payload);
    },
    async drainContexts(id, payload) {
      // The initial online refresh follows the restored selection with a second
      // canonical context read. Drain that follow-up too so no 120s test timeout
      // stays attached to an intentionally unresolved fetch.
      for (let round = 0; round < 4 && (contextRequests.get(id) || []).length; round += 1) {
        api.resolveContexts(id, payload);
        await settleAll(3);
      }
    }
  };
  return api;
}

function livePart(sessionId, messageId, partId, text) {
  // OpenCode 1.x message.part.updated carries the session id on the nested
  // part, not as a sibling of `part` in the event properties.
  return {
    part: {
      id: partId,
      sessionID: sessionId,
      messageID: messageId,
      type: "text",
      text
    },
    delta: text
  };
}

test("a delayed v1 stream event from the previous OpenCode session cannot render in the newly selected session", async t => {
  const ui = await harness(t);
  await ui.drainContexts(sessionA.id, [
    user("ua", "prompt A"),
    assistant("aa", "saved answer A")
  ]);
  assert.match(ui.root.querySelector("#ocxTranscript").textContent, /saved answer A/);

  ui.clickSession(sessionB.id);
  await settleAll(2);
  ui.resolveContexts(sessionB.id, [
    user("ub", "prompt B"),
    assistant("ab", "saved answer B")
  ]);
  await settleAll();
  const transcript = () => ui.root.querySelector("#ocxTranscript").textContent;
  assert.match(transcript(), /saved answer B/);
  assert.doesNotMatch(transcript(), /saved answer A/);

  ui.emit("message.part.updated", livePart(sessionA.id, "message-a", "part-a", "STALE_A_RESPONSE"));
  assert.doesNotMatch(transcript(), /STALE_A_RESPONSE/);

  ui.emit("message.part.updated", livePart(sessionB.id, "message-b", "part-b", "LIVE_B_RESPONSE"));
  assert.match(transcript(), /LIVE_B_RESPONSE/);
});

test("an outdated OpenCode context response cannot overwrite a newer session selection", async t => {
  const ui = await harness(t);
  await ui.drainContexts(sessionA.id, [
    user("ua", "prompt A"),
    assistant("aa", "initial answer A")
  ]);

  ui.clickSession(sessionB.id);
  await settleAll(2);
  ui.clickSession(sessionA.id);
  await settleAll(2);
  assert.ok(ui.pendingContexts(sessionB.id).length > 0, "B context request is pending");
  assert.ok(ui.pendingContexts(sessionA.id).length > 0, "A context request is pending");

  ui.resolveContexts(sessionB.id, [
    user("ub", "prompt B"),
    assistant("ab", "STALE_B_CONTEXT")
  ]);
  await settleAll();
  assert.doesNotMatch(ui.root.querySelector("#ocxTranscript").textContent, /STALE_B_CONTEXT/);

  ui.resolveContexts(sessionA.id, [
    user("ua2", "prompt A again"),
    assistant("aa2", "latest answer A")
  ]);
  await settleAll();
  const transcript = ui.root.querySelector("#ocxTranscript").textContent;
  assert.match(transcript, /latest answer A/);
  assert.doesNotMatch(transcript, /STALE_B_CONTEXT/);
});
