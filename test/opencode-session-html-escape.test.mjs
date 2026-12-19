import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import * as i18nCore from "../src/i18n-core.mjs";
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

const opencodeSource = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
const compiled = compile(opencodeSource);
const compiledBounds = compile(await readFile(new URL("../src/bounded-transcript.ts", import.meta.url), "utf8"));
const settle = () => new Promise(resolve => setImmediate(resolve));

async function mountOpenCodeHarness(t, {
  sessionListPayload = [],
  contextPayload = [],
  locationDirectory = "/workspace/project",
  listFailures = 0
} = {}) {
  const dom = new JSDOM('<!doctype html><main id="root"></main>', {
    url: "https://devmoter.example/chat",
    runScripts: "outside-only"
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const root = window.document.querySelector("#root");
  window.Headers = Headers;
  window.requestAnimationFrame = callback => { callback(); return 1; };
  window.setTimeout = () => 1;
  window.clearTimeout = () => {};
  window.EventSource = class {
    addEventListener() {}
    close() {}
  };

  if (sessionListPayload[0]?.id) {
    window.localStorage.setItem("opencode-pocket-opencode-session", sessionListPayload[0].id);
  }

  let remainingListFailures = listFailures;
  window.fetch = async input => {
    const url = new URL(String(input), window.location.href);
    const path = url.pathname;
    if (path === "/api/opencode/session" && remainingListFailures > 0) {
      remainingListFailures -= 1;
      return new Response(JSON.stringify({ error: "list unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" }
      });
    }
    let payload = [];
    if (path === "/api/opencode/location") payload = { directory: locationDirectory };
    else if (path === "/api/opencode/pocket/providers") payload = { all: [], connected: [] };
    else if (path === "/api/opencode/agent") payload = [{ id: "build" }, { id: "plan" }];
    else if (path === "/api/opencode/session") payload = sessionListPayload;
    else if (path === "/api/opencode/session/active") payload = {};
    else if (path.endsWith("/context")) payload = contextPayload;
    else if (path === "/api/user-automation/slash") payload = { commands: [] };
    return new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json" }
    });
  };

  const evaluate = (code, require) => {
    const exports = {};
    window.Function("require", "exports", code)(require, exports);
    return exports;
  };
  const bounds = evaluate(compiledBounds, name => {
    if (name === "./i18n") return i18nCore;
    throw new Error(`Unexpected bounds import: ${name}`);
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
  await settle();
  await settle();
  return { root, window, controller };
}

test("OpenCode session details, sidebar rows, location, and empty transcript render dynamic strings as plain text", async t => {
  const hostileId = '<img src=x onerror=alert("id")>';
  const hostileTitle = '<script>alert("title")</script><b>Session</b>';
  const hostileAgent = '<img src=x onerror=alert("agent")>';
  const hostileModel = '<svg onload=alert("model")>';
  const hostileDir = '/workspace/<img src=x onerror=alert("dir")>';

  const { root } = await mountOpenCodeHarness(t, {
    locationDirectory: hostileDir,
    sessionListPayload: [{
      id: hostileId,
      title: hostileTitle,
      agent: hostileAgent,
      model: { modelID: hostileModel },
      directory: hostileDir,
      tokens: { input: 12, output: 34 },
      cost: 0.0123
    }],
    contextPayload: []
  });

  // Topbar title, sidebar directory, sidebar row, and empty-session transcript heading
  assert.equal(root.querySelector("#ocxSessionTitle").textContent, hostileTitle);
  assert.equal(root.querySelector("#ocxSidebarDirectory").textContent, hostileDir);
  assert.equal(root.querySelector("#ocxSessions .ocx-session-row strong").textContent, hostileTitle);
  assert.equal(root.querySelector("#ocxTranscript .ocx-welcome.compact h2").textContent, hostileTitle);

  for (const container of [
    root.querySelector("#ocxSessionTitle"),
    root.querySelector("#ocxSidebarDirectory"),
    root.querySelector("#ocxSessions"),
    root.querySelector("#ocxTranscript")
  ]) {
    assert.equal(container.querySelector("script, img, svg, b"), null);
  }

  // Open session details modal (formerly innerHTML in showSessionDetails)
  root.querySelector("#ocxSessionTitleButton").click();
  const modal = root.querySelector("#ocxModal");
  assert.equal(modal.classList.contains("hidden"), false);
  assert.equal(root.querySelector("#ocxModalTitle").textContent, hostileTitle);
  assert.equal(root.querySelector("#ocxModalSubtitle").textContent, hostileId);

  const detailValues = [...root.querySelectorAll("#ocxModalBody .ocx-detail-grid strong")].map(el => el.textContent);
  assert.equal(detailValues[0], hostileAgent);
  assert.equal(detailValues[1], hostileModel);
  assert.equal(detailValues[2], hostileDir);
  assert.equal(detailValues[5], "0.0123");
  assert.equal(modal.querySelector("script, img, svg, b"), null);
});

test("OpenCode history empty states (empty list, unmatched HTML search query, and error state) do not interpret HTML", async t => {
  const emptyHarness = await mountOpenCodeHarness(t, { sessionListPayload: [] });
  const emptyEl = emptyHarness.root.querySelector("#ocxSessions .ocx-empty");
  assert.ok(emptyEl, "empty session list renders .ocx-empty");
  assert.equal(emptyEl.querySelector("script, img, svg"), null);

  const searchInput = emptyHarness.root.querySelector("#ocxSessionSearch");
  searchInput.value = '<img src=x onerror=alert("q")>';
  searchInput.dispatchEvent(new emptyHarness.window.Event("input", { bubbles: true }));
  const noMatchEl = emptyHarness.root.querySelector("#ocxSessions .ocx-empty");
  assert.ok(noMatchEl, "unmatched search renders .ocx-empty");
  assert.equal(noMatchEl.querySelector("script, img, svg"), null);

  const errorHarness = await mountOpenCodeHarness(t, { listFailures: 1 });
  const retryNotice = errorHarness.root.querySelector("#ocxSessions [data-history-retry]");
  assert.ok(retryNotice, "failed history load renders retry notice");
  assert.equal(retryNotice.querySelector("script, img, svg"), null);
});

test("opencode.ts avoids runtime innerHTML/outerHTML/insertAdjacentHTML/document.write outside initial root shell", () => {
  const innerHtmlMatches = [...opencodeSource.matchAll(/\.innerHTML\s*=/g)];
  assert.equal(innerHtmlMatches.length, 1, "only initial root.innerHTML mount should assign innerHTML");
  assert.match(opencodeSource.slice(innerHtmlMatches[0].index - 10, innerHtmlMatches[0].index + 20), /root\.innerHTML\s*=/);
  assert.doesNotMatch(opencodeSource, /\.outerHTML\s*=|insertAdjacentHTML|document\.write\s*\(/);
});
