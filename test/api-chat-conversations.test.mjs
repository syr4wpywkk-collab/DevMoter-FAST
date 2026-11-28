import test from "node:test";
import assert from "node:assert/strict";
import * as i18nCore from "../src/i18n-core.mjs";
import { readFile } from "node:fs/promises";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import { renderChatMarkdown } from "../src/chat-markdown.mjs";
import * as fetchTimeout from "../src/fetch-with-timeout.mjs";
import * as providerCatalog from "../src/api-provider-catalog.mjs";
import * as apiAttachment from "../src/api-attachment.mjs";
import * as apiModelLabel from "../src/api-model-label.mjs";
import * as chatDraft from "../src/chat-draft.mjs";
import * as apiError from "../src/api-error.mjs";
import * as transcriptActions from "../src/chat-transcript-actions.mjs";
import * as chatHistoryTrigger from "../src/chat-history-trigger.mjs";

const source = await readFile(new URL("../src/api-chat.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;
const settle = () => new Promise(resolve => setImmediate(resolve));
const reply = payload => new Response(JSON.stringify(payload), {
  headers: { "content-type": "application/json" }
});

async function harness(t, { rejectOnAbort = false } = {}) {
  const dom = new JSDOM('<!doctype html><main id="root"></main>', {
    url: "https://devmoter.example/chat", runScripts: "outside-only"
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const root = window.document.querySelector("#root");
  const providers = [
    { id: "alpha", name: "Alpha", ready: true, protocol: "openai-compatible", baseUrl: "https://alpha.example/v1", models: ["alpha-1", "alpha-2"], reasoningModes: ["auto", "low", "high"] },
    { id: "beta", name: "Beta", ready: true, protocol: "anthropic", baseUrl: "https://beta.example", models: ["beta-1", "beta-2"], reasoningModes: ["auto", "medium", "high"] }
  ];
  const requests = [];
  const chats = [];
  const uploads = [];
  const copied = [];
  let providerFetchFails = false;
  let malformedProviderCatalog = false;
  let duplicateProviderIds = false;
  let unsupportedProviderProtocol = false;
  let providerFetchManual = false;
  const providerFetches = [];
  window.Headers = Headers;
  window.AbortController = AbortController;
  window.URL.createObjectURL = file => `blob:https://devmoter.example/${file.name}`;
  window.URL.revokeObjectURL = () => {};
  Object.defineProperty(window.navigator, "clipboard", {
    value: { writeText: async text => copied.push(text) }
  });
  window.localStorage.setItem("devmoter-device-token", "paired-test-device");
  window.localStorage.setItem("opencode-pocket-project", "project-1");
  window.fetch = (input, init = {}) => {
    const path = new URL(String(input), window.location.href).pathname;
    const request = { path, init, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body };
    requests.push(request);
    if (path === "/api/llm/chat" || (path === "/api/llm/attachments" && init.method === "POST")) {
      // Deliberately allow late resolution after abort to exercise the UI's own
      // generation boundary independently of fetch cancellation behavior.
      return new Promise((resolve, reject) => {
        request.resolve = payload => resolve(reply(payload));
        if (rejectOnAbort) init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        (path === "/api/llm/chat" ? chats : uploads).push(request);
      });
    }
    if (path === "/api/llm/providers") {
      if (providerFetchManual) {
        return new Promise(resolve => providerFetches.push({ resolve: payload => resolve(reply(payload)) }));
      }
      return Promise.resolve(providerFetchFails
        ? new Response(JSON.stringify({ error: "temporary provider outage" }), { status: 503, headers: { "content-type": "application/json" } })
        : reply(malformedProviderCatalog
          ? { providers: "temporary-corruption" }
          : duplicateProviderIds
            ? { providers: [providers[0], { ...providers[0], name: "Duplicate identity" }] }
            : unsupportedProviderProtocol
              ? { providers: [{ ...providers[0], protocol: "unsupported-protocol" }] }
            : { providers }));
    }
    if (path === "/api/llm/presets") return Promise.resolve(reply({ presets: [
      { id: "custom", name: "Custom", protocol: "openai-compatible", baseUrl: "https://custom.example/v1" }
    ] }));
    return Promise.resolve(reply({}));
  };
  const exports = {};
  const modules = {
    "./i18n": i18nCore,
    "./chat-markdown.mjs": { renderChatMarkdown },
    "./chat-draft.mjs": chatDraft,
    "./api-error.mjs": apiError,
    "./chat-transcript-actions.mjs": transcriptActions,
    "./chat-history-trigger.mjs": chatHistoryTrigger,
    "./fetch-with-timeout.mjs": fetchTimeout,
    "./api-provider-catalog.mjs": providerCatalog,
    "./api-attachment.mjs": apiAttachment,
    "./api-model-label.mjs": apiModelLabel
  };
  window.Function("require", "exports", compiled)(name => {
    if (name.endsWith(".css")) return {};
    assert.ok(Object.hasOwn(modules, name), `unexpected module: ${name}`);
    return modules[name];
  }, exports);
  const controller = exports.mountApiChat(root);
  await settle();
  const select = (id, value) => {
    const node = root.querySelector(`#${id}`);
    node.value = value;
    node.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  return {
    root, window, controller, requests, chats, uploads, copied, providers, select,
    failProviderFetch: value => { providerFetchFails = value; },
    setMalformedProviderCatalog: value => { malformedProviderCatalog = value; },
    setDuplicateProviderIds: value => { duplicateProviderIds = value; },
    setUnsupportedProviderProtocol: value => { unsupportedProviderProtocol = value; },
    setProviderFetchManual: value => { providerFetchManual = value; },
    providerFetches,
    history: () => [...root.querySelectorAll("#apiHistory .api-history-row")],
    historyChat(title) {
      const row = this.history().find(node => node.querySelector("strong")?.textContent === title);
      assert.ok(row, `history entry for ${title}`);
      return row;
    },
    submit(text) {
      root.querySelector("#apiPrompt").value = text;
      root.querySelector("#apiForm").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      return chats.at(-1);
    },
    async answer(text, content) {
      const request = this.submit(text);
      request.resolve({ message: { content } });
      await settle();
      return request;
    }
  };
}

test("provider refresh failure preserves choices but blocks send until retry succeeds", async t => {
  const ui = await harness(t);
  const provider = ui.root.querySelector("#apiProvider");
  const model = ui.root.querySelector("#apiModel");
  const previousProvider = provider.value;
  const previousModel = model.value;
  assert.ok(provider.options.length > 1);
  // No billing disclaimer and no "· Ready" line: the foot holds the selectors.
  assert.equal(ui.root.querySelector("#apiBillingNotice"), null);
  assert.equal(ui.root.querySelector("#apiStatus").textContent, "");
  assert.ok(ui.root.querySelector(".api-composer-foot .api-picker-row #apiModel"));

  ui.failProviderFetch(true);
  await ui.controller.refresh();
  assert.equal(provider.value, previousProvider);
  assert.equal(model.value, previousModel);
  assert.ok(provider.options.length > 1, "existing provider choices remain visible");
  assert.equal(ui.root.querySelector("#apiSend").disabled, true, "stale catalog cannot submit");

  ui.failProviderFetch(false);
  await ui.controller.refresh();
  assert.equal(provider.value, previousProvider);
  assert.equal(model.value, previousModel);
  assert.equal(ui.root.querySelector("#apiSend").disabled, false);
});

test("stale provider catalog responses cannot overwrite the latest refresh", async t => {
  const ui = await harness(t);
  ui.setProviderFetchManual(true);
  const olderRefresh = ui.controller.refresh();
  await settle();
  const newerRefresh = ui.controller.refresh();
  await settle();
  assert.equal(ui.providerFetches.length, 2);

  const latestProvider = {
    id: "latest", name: "Latest", ready: true, protocol: "openai-compatible",
    baseUrl: "https://latest.example/v1", models: ["latest-model"]
  };
  ui.providerFetches[1].resolve({ providers: [latestProvider] });
  await newerRefresh;
  ui.providerFetches[0].resolve({ providers: ui.providers });
  await olderRefresh;

  assert.deepEqual([...ui.root.querySelectorAll("#apiProvider option")].map(option => option.value), ["latest"]);
  assert.equal(ui.root.querySelector("#apiProvider").value, "latest");
});

test("malformed provider catalogs preserve existing choices and block send", async t => {
  const ui = await harness(t);
  const provider = ui.root.querySelector("#apiProvider");
  const model = ui.root.querySelector("#apiModel");
  const previousProvider = provider.value;
  const previousModel = model.value;
  const previousChoices = [...provider.options].map(option => option.value);

  ui.setMalformedProviderCatalog(true);
  await ui.controller.refresh();

  assert.deepEqual([...provider.options].map(option => option.value), previousChoices);
  assert.equal(provider.value, previousProvider);
  assert.equal(model.value, previousModel);
  assert.equal(ui.root.querySelector("#apiSend").disabled, true);
  assert.match(ui.root.querySelector("#apiStatus").textContent, /invalid provider catalog/);
});

test("duplicate provider identities reject the whole catalog without changing selection", async t => {
  const ui = await harness(t);
  const previousValues = [...ui.root.querySelectorAll("#apiProvider option")].map(option => option.value);
  const previousProvider = ui.root.querySelector("#apiProvider").value;
  ui.setDuplicateProviderIds(true);

  await ui.controller.refresh();

  assert.deepEqual([...ui.root.querySelectorAll("#apiProvider option")].map(option => option.value), previousValues);
  assert.equal(ui.root.querySelector("#apiProvider").value, previousProvider);
  assert.equal(ui.root.querySelector("#apiSend").disabled, true);
  assert.match(ui.root.querySelector("#apiStatus").textContent, /invalid provider catalog/);
});

test("unsupported provider protocols preserve choices and block sends", async t => {
  const ui = await harness(t);
  const previousValues = [...ui.root.querySelectorAll("#apiProvider option")].map(option => option.value);
  ui.setUnsupportedProviderProtocol(true);

  await ui.controller.refresh();

  assert.deepEqual([...ui.root.querySelectorAll("#apiProvider option")].map(option => option.value), previousValues);
  assert.equal(ui.root.querySelector("#apiSend").disabled, true);
  assert.match(ui.root.querySelector("#apiStatus").textContent, /invalid provider catalog/);
});

test("API Chat timeout aborts the request, retains the prompt, and restores send controls", async t => {
  const ui = await harness(t, { rejectOnAbort: true });
  const scheduled = [];
  ui.window.setTimeout = (callback, delay) => {
    scheduled.push({ callback, delay });
    return scheduled.length;
  };
  ui.window.clearTimeout = () => {};

  const request = ui.submit("Keep this prompt after timeout");
  const timeout = scheduled.find(item => item.delay === 120_000);
  assert.ok(timeout, "chat request installs a bounded timeout");
  timeout.callback();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(request.init.signal.aborted, true);
  assert.equal(ui.root.querySelector(".api-message.user")?.textContent, "Keep this prompt after timeout");
  assert.match(ui.root.querySelector(".api-message.assistant")?.textContent || "", /timed out/i);
  assert.equal(ui.root.querySelector("#apiSend").disabled, false);
});

test("#349: while a reply is pending the send button is Stop and cancels only that request", async t => {
  const ui = await harness(t, { rejectOnAbort: true });
  const send = ui.root.querySelector("#apiSend");
  const request = ui.submit("Stop me");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(send.disabled, false, "Stop stays clickable while the reply is pending");
  assert.equal(send.getAttribute("aria-label"), "Stop");
  ui.root.querySelector("#apiForm").dispatchEvent(new ui.window.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request.init.signal.aborted, true);
  assert.equal(ui.root.querySelector("#apiStatus").textContent, "Stopped");
  assert.equal(ui.root.querySelector(".api-message.user")?.textContent, "Stop me", "the prompt stays in the conversation");
  assert.equal(ui.root.querySelector(".api-message.assistant"), null, "no error bubble for a user stop");
  assert.equal(send.getAttribute("aria-label"), "Send");
});

test("manual stop takes effect immediately and ignores a late provider response", async t => {
  const ui = await harness(t);
  const send = ui.root.querySelector("#apiSend");
  const request = ui.submit("Stop before the provider answers");
  await settle();
  assert.equal(send.getAttribute("aria-label"), "Stop");

  ui.root.querySelector("#apiForm").dispatchEvent(new ui.window.Event("submit", { bubbles: true, cancelable: true }));
  await settle();

  assert.equal(request.init.signal.aborted, true);
  assert.equal(send.getAttribute("aria-label"), "Send", "stop is not blocked on provider settlement");
  assert.equal(ui.root.querySelector("#apiStatus").textContent, "Stopped");

  request.resolve({ message: { content: "LATE RESPONSE AFTER STOP" } });
  await settle();
  assert.ok(!ui.root.querySelector("#apiTranscript").textContent.includes("LATE RESPONSE AFTER STOP"));
  assert.equal(ui.root.querySelectorAll(".api-message.assistant").length, 0);
});

test("API conversations restore raw messages and provider choices with safe Markdown and exact copy", async t => {
  const ui = await harness(t);
  const form = ui.root.querySelector("#apiForm");
  const selects = ["apiProvider", "apiModel", "apiReasoning"].map(id => ui.root.querySelector(`#${id}`));
  for (const select of selects) assert.equal(select.closest("form"), form, "real select lives in composer");
  ui.select("apiModel", "alpha-2");
  ui.select("apiReasoning", "high");
  const raw = "## First answer\n\n**Ready**\n\n<script>alert(1)</script>\n\n```js\n  value  \n```\n";
  const first = ui.submit("First conversation");
  assert.deepEqual(selects.map(select => select.disabled), [true, true, true]);
  assert.equal(first.body.providerId, "alpha");
  assert.equal(first.body.model, "alpha-2");
  assert.equal(first.body.reasoning, "high");
  assert.equal(first.init.headers.get("x-devmoter-device-token"), "paired-test-device");
  assert.ok(first.init.headers.get("x-pocket-operation-id"));
  first.resolve({ message: { content: raw } });
  await settle();
  assert.deepEqual(selects.map(select => select.disabled), [false, false, false]);
  const answer = ui.root.querySelector(".api-message.assistant");
  assert.equal(answer.querySelector("h2").textContent, "First answer");
  assert.equal(answer.querySelector("strong").textContent, "Ready");
  assert.equal(answer.querySelector("script"), null);
  answer.querySelector(".dm-code-copy").click();
  answer.querySelector(".api-message-copy").click();
  assert.deepEqual(ui.copied, ["  value  \n", raw]);
  answer.querySelector("h2").textContent = "tampered heading";
  answer.querySelector(".api-message-copy").click();
  assert.equal(ui.copied.at(-1), raw, "whole-response copy is source-backed after DOM mutation");
  answer.querySelector(".api-message-bubble").textContent = "tampered rendered response";

  ui.root.querySelector("#apiNewChat").click();
  assert.equal(ui.root.querySelectorAll(".api-message").length, 0);
  ui.select("apiProvider", "beta");
  ui.select("apiModel", "beta-2");
  ui.select("apiReasoning", "medium");
  await ui.answer("Second conversation", "Second answer\n");
  ui.historyChat("First conversation").click();
  assert.deepEqual(selects.map(select => select.value), ["alpha", "alpha-2", "high"]);
  assert.equal(ui.root.querySelector(".api-message.user").textContent, "First conversation");
  const restored = ui.root.querySelector(".api-message.assistant");
  assert.equal(restored.querySelector("h2").textContent, "First answer");
  restored.querySelector(".api-message-copy").click();
  assert.equal(ui.copied.at(-1), raw, "history restores canonical raw text rather than rendered text");
  ui.historyChat("Second conversation").click();
  assert.deepEqual(selects.map(select => select.value), ["beta", "beta-2", "medium"]);
  assert.match(ui.root.querySelector(".api-message.assistant").textContent, /Second answer/);
  assert.ok(ui.history().some(row => row.classList.contains("active") || row.getAttribute("aria-current") === "true"));
  // History is still tab-scoped (never persisted below), but the drawer no longer explains it in copy.
  assert.doesNotMatch(ui.root.querySelector("#apiSidebar").textContent, /このタブの会話|再読み込みするまで|SETTINGS|DevMoterサーバー側だけ/);
  for (const key of Object.keys(ui.window.localStorage)) assert.doesNotMatch(key, /conversation|history/i);

  ui.root.querySelector("#apiSettingsTop").click();
  await settle();
  assert.equal(ui.root.querySelector("#apiSettingsModal").classList.contains("hidden"), false);
  assert.ok(ui.requests.some(request => request.path === "/api/llm/presets"));
  assert.equal(ui.root.querySelectorAll(".api-provider-settings-item").length, 2);
});

test("new chat and history switching abort active responses and reject late replies", async t => {
  const ui = await harness(t);
  const old = ui.submit("Old pending conversation");
  ui.root.querySelector("#apiNewChat").click();
  assert.equal(old.init.signal.aborted, true);
  const current = ui.submit("New conversation");
  old.resolve({ message: { content: "STALE AFTER NEW CHAT" } });
  await settle();
  assert.ok(!ui.root.querySelector("#apiTranscript").textContent.includes("STALE"));
  assert.equal(ui.root.querySelector("#apiSend").getAttribute("aria-label"), "Stop", "old finally does not clear current sending state");
  current.resolve({ message: { content: "Current answer" } });
  await settle();
  const pending = ui.submit("Pending before switching history");
  ui.historyChat("Old pending conversation").click();
  assert.equal(pending.init.signal.aborted, true);
  pending.resolve({ message: { content: "STALE AFTER HISTORY SWITCH" } });
  await settle();
  assert.equal(ui.root.querySelectorAll(".api-message.assistant").length, 0);
  assert.equal(ui.root.querySelector(".api-message.user").textContent, "Old pending conversation");
  ui.historyChat("New conversation").click();
  assert.equal(ui.root.querySelectorAll(".api-message.assistant").length, 1);
  assert.ok(!ui.root.querySelector("#apiTranscript").textContent.includes("STALE"));
});

test("uploading disables conversation navigation until the attachment belongs to its original chat", async t => {
  const ui = await harness(t);
  await ui.answer("Archived conversation", "Archived answer");
  ui.root.querySelector("#apiNewChat").click();
  const prompt = ui.root.querySelector("#apiPrompt");
  prompt.value = "Image draft";
  const imageInput = ui.root.querySelector("#apiImageInput");
  const file = new ui.window.File(["image bytes"], "photo.png", { type: "image/png" });
  Object.defineProperty(imageInput, "files", { configurable: true, value: [file] });
  imageInput.dispatchEvent(new ui.window.Event("change", { bubbles: true }));
  await settle();
  assert.equal(ui.uploads.length, 1);
  assert.equal(ui.root.querySelector("#apiNewChat").disabled, true);
  assert.ok(ui.history().length > 0);
  assert.ok(ui.history().every(row => row.disabled));
  ui.root.querySelector("#apiNewChat").click();
  ui.historyChat("Archived conversation").click();
  assert.equal(prompt.value, "Image draft");
  assert.equal(ui.root.querySelectorAll(".api-message").length, 0);
  ui.uploads[0].resolve({ attachment: { id: "123e4567-e89b-42d3-a456-426614174000", name: "photo.png", mime: "image/png", size: file.size } });
  await settle();
  assert.equal(ui.root.querySelector("#apiNewChat").disabled, false);
  assert.ok(ui.history().every(row => !row.disabled));
  assert.match(ui.root.querySelector("#apiAttachments").textContent, /photo\.png/);
  const request = ui.submit("Image draft");
  assert.equal(request.body.messages.at(-1).attachments[0].id, "123e4567-e89b-42d3-a456-426614174000");
  request.resolve({ message: { content: "Image answer" } });
  await settle();
  ui.historyChat("Archived conversation").click();
  assert.ok(!ui.root.querySelector("#apiTranscript").textContent.includes("photo.png"));
  ui.historyChat("Image draft").click();
  assert.match(ui.root.querySelector("#apiTranscript").textContent, /photo\.png/);
});

test("malformed upload responses do not enter conversation attachment state", async t => {
  const ui = await harness(t);
  const imageInput = ui.root.querySelector("#apiImageInput");
  const file = new ui.window.File(["image bytes"], "photo.png", { type: "image/png" });
  Object.defineProperty(imageInput, "files", { configurable: true, value: [file] });
  imageInput.dispatchEvent(new ui.window.Event("change", { bubbles: true }));
  const request = ui.uploads.at(-1);
  assert.ok(request);
  request.resolve({ attachment: { name: "photo.png", mime: "image/png", size: file.size } });
  await settle();

  assert.equal(ui.root.querySelectorAll(".api-attachment-chip").length, 0);
  assert.match(ui.root.querySelector("#apiStatus").textContent, /invalid attachment response/);
  ui.submit("");
  assert.equal(ui.chats.length, 0, "invalid attachment is not sent to the provider");
});

test("memory history keeps at most 20 conversations and 100 messages per conversation", async t => {
  const ui = await harness(t);
  for (let index = 0; index < 52; index += 1) {
    const request = await ui.answer(`Long conversation ${index}`, `Reply ${index}`);
    assert.ok(request.body.messages.length <= 100);
  }
  assert.equal(ui.root.querySelectorAll(".api-message").length, 100);
  assert.ok(![...ui.root.querySelectorAll(".api-message.user")].some(row => row.textContent === "Long conversation 0"));
  for (let index = 0; index < 21; index += 1) {
    ui.root.querySelector("#apiNewChat").click();
    await ui.answer(`Bounded chat ${index}`, `Answer ${index}`);
    assert.ok(ui.history().length <= 20);
  }
  assert.equal(ui.history().length, 20);
  assert.ok(!ui.history().some(row => row.textContent.includes("Long conversation 0")));
  assert.ok(!ui.history().some(row => row.textContent.includes("Bounded chat 0")));
  ui.historyChat("Bounded chat 1").click();
  assert.equal(ui.root.querySelector(".api-message.user").textContent, "Bounded chat 1");
});

test("API Chat drafts stay with their project and are never sent by a project switch", async t => {
  const ui = await harness(t);
  const prompt = ui.root.querySelector("#apiPrompt");
  const surfaceChanged = () => ui.window.dispatchEvent(new ui.window.CustomEvent("devmoter:surface-changed"));

  prompt.value = "draft for project one";
  prompt.dispatchEvent(new ui.window.Event("input", { bubbles: true }));

  ui.window.localStorage.setItem("opencode-pocket-project", "project-2");
  // Submitting before the surface noticed the switch must not send project one's draft.
  ui.root.querySelector("#apiForm").dispatchEvent(new ui.window.Event("submit", { bubbles: true, cancelable: true }));
  assert.equal(ui.chats.length, 0);
  assert.equal(prompt.value, "");

  prompt.value = "draft for project two";
  prompt.dispatchEvent(new ui.window.Event("input", { bubbles: true }));
  ui.window.localStorage.setItem("opencode-pocket-project", "project-1");
  surfaceChanged();
  assert.equal(prompt.value, "draft for project one");
  assert.equal(ui.chats.length, 0);

  const stored = Object.keys(ui.window.sessionStorage).filter(key => key.startsWith("devmoter-chat-draft:"));
  assert.deepEqual(stored.sort(), ["devmoter-chat-draft:v1:api-chat:project-1", "devmoter-chat-draft:v1:api-chat:project-2"]);

  await ui.answer("draft for project one", "done");
  assert.equal(ui.window.sessionStorage.getItem("devmoter-chat-draft:v1:api-chat:project-1"), null);
  assert.equal(ui.window.sessionStorage.getItem("devmoter-chat-draft:v1:api-chat:project-2"), "draft for project two");
});

test("API Chat copies the latest answer of the active conversation only", async t => {
  const ui = await harness(t);
  const copyLatest = ui.root.querySelector("#apiCopyLatest");
  const status = ui.root.querySelector("#apiStatus");

  copyLatest.click();
  await settle();
  assert.deepEqual(ui.copied, []);
  assert.notEqual(status.textContent, "");
  assert.equal(ui.chats.length, 0);

  await ui.answer("First question", "First answer");
  await ui.answer("Second question", "Second answer");
  copyLatest.click();
  await settle();
  assert.deepEqual(ui.copied, ["Second answer"]);

  ui.root.querySelector("#apiNewChat").click();
  copyLatest.click();
  await settle();
  assert.deepEqual(ui.copied, ["Second answer"], "a new conversation has no answer to copy");
  assert.equal(ui.chats.length, 2);
});
