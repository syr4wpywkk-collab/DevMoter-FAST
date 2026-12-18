import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import ts from "typescript-legacy";
import { JSDOM } from "jsdom";
import * as i18nCore from "../src/i18n-core.mjs";
import { createCodexApprovalQueue } from "../src/codex-approval-queue.mjs";
import { CodexBridge } from "../server/codex-bridge.mjs";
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeChild() {
  const child = new PassThrough();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

const threadA = { id: "thread-a", name: "Thread A", cwd: "/workspace/project" };

async function uiHarness(t, options = {}) {
  const dom = new JSDOM('<!doctype html><main id="root"></main>', {
    url: "https://devmoter.example/?surface=codex",
    runScripts: "outside-only"
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document } = window;
  const approvalPosts = [];
  let eventSource;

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
  const threadRead = threadId => okRpc({
    thread: {
      id: threadId,
      status: { type: "idle" },
      turns: [{
        id: `${threadId}-turn`,
        status: "completed",
        items: [
          { type: "userMessage", content: [{ type: "text", text: "run checks" }] },
          { type: "agentMessage", text: "working" }
        ]
      }]
    }
  });

  window.fetch = (input, init = {}) => {
    const path = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (path === "/api/codex/approval") {
      approvalPosts.push(body);
      if (typeof options.onApprovalPost === "function") {
        return options.onApprovalPost(body, ok);
      }
      return Promise.resolve(ok({ ok: true }));
    }
    if (path === "/api/projects") return Promise.resolve(ok({ projects: [] }));
    if (path.startsWith("/api/workspace-control/events")) return Promise.resolve(ok({ events: [] }));
    if (path !== "/api/codex/rpc") return Promise.resolve(ok({}));
    const { method, params } = body;
    if (method === "model/list") return Promise.resolve(okRpc({ models: [] }));
    if (method === "thread/list") return Promise.resolve(okRpc({ data: [threadA] }));
    if (method === "thread/resume") return Promise.resolve(okRpc({}));
    if (method === "thread/read") return Promise.resolve(threadRead(String(params?.threadId || threadA.id)));
    return Promise.resolve(okRpc({}));
  };

  const recordAgentAction = options.recordAgentAction || (async () => null);
  const matchRememberedPermission = options.matchRememberedPermission || (async () => ({ matched: false }));

  window.exports = {};
  window.Function("require", "exports", compiled)(name => {
    if (modules.has(name)) return modules.get(name);
    if (name === "./i18n") return { speechRecognitionLanguage: () => "en-US", ...i18nCore };
    if (name === "./dev-workflows-ui") return { createDevWorkflowPanel: () => ({ show: async () => {} }) };
    if (name === "./mcp-result") return { isMcpToolItem: () => false, mcpToolSummary: () => ({}), normalizeStructuredMcpResult: value => ({ value, rawText: "", truncated: false }) };
    if (name === "./bounded-transcript") return { enforceTranscriptLimit() {} };
    if (name === "./wake-lock") return { setWakeLockExecutionActive() {} };
    if (name === "./safety-client") {
      return {
        runPreExecutionGuard: async () => ({ decision: "allow" }),
        guardMessage: () => "",
        continueAgentRun: async () => {},
        loopMessage: () => "",
        matchRememberedPermission,
        recordAgentAction,
        rememberPermission: async () => {},
        scanCommand: async () => ({ dangerous: false })
      };
    }
    if (name.endsWith(".css")) return {};
    throw new Error(`Unexpected module: ${name}`);
  }, window.exports);

  const controller = window.exports.mountCodexRemote(document.getElementById("root"));
  controller.setOnline(true);
  await settleAll(12);
  return { document, eventSource, approvalPosts };
}

test("createCodexApprovalQueue preserves FIFO order, per-ID state, deduplication, and thread isolation", () => {
  const queue = createCodexApprovalQueue();

  const seq1 = queue.reserve(101);
  const seq2 = queue.reserve("req-102");
  const seq3 = queue.reserve("req-103");
  assert.ok(seq1 < seq2 && seq2 < seq3);

  // Even if req-102 finishes async check before 101, 101 keeps its earlier seq.
  // Once req-102 is selected as current, it stays sticky so the UI does not swap under the user.
  queue.enqueue({ id: "req-102", method: "item/commandExecution/requestApproval", params: { command: "echo 2" } }, { threadId: "t1", seq: seq2 });
  assert.equal(queue.current("t1")?.id, "req-102");

  queue.enqueue({ id: 101, method: "item/commandExecution/requestApproval", params: { command: "echo 1" } }, { threadId: "t1", seq: seq1 });
  queue.enqueue({ id: "req-103", method: "item/fileChange/requestApproval", params: { grantRoot: "/tmp" } }, { threadId: "t2", seq: seq3 });

  // Duplicate ID does not duplicate or overwrite state.
  const dup = queue.enqueue({ id: 101, method: "item/commandExecution/requestApproval", params: { command: "echo 1" } }, { threadId: "t1" });
  assert.equal(dup.enqueued, false);
  assert.equal(dup.reason, "duplicate");

  assert.equal(queue.count("t1"), 2);
  assert.equal(queue.count("t2"), 1);
  assert.equal(queue.current("t1")?.id, "req-102");
  assert.equal(queue.current("t2")?.id, "req-103");

  // State transitions are per-ID.
  assert.equal(queue.markSubmitting("req-102"), true);
  assert.equal(queue.markSubmitting("req-102"), false);
  assert.equal(queue.get("req-102")?.state, "submitting");
  assert.equal(queue.get(101)?.state, "pending");

  // Resolving req-102 advances thread t1 to 101 without affecting thread t2.
  assert.equal(queue.resolve("req-102"), true);
  assert.equal(queue.current("t1")?.id, 101);
  assert.equal(queue.current("t2")?.id, "req-103");

  // ID-less serverRequest/resolved must not wipe multiple pending entries across unknown IDs,
  // and only resolves when a single entry remains in that thread.
  queue.enqueue({ id: "req-104", method: "item/commandExecution/requestApproval", params: { command: "echo 4" } }, { threadId: "t1" });
  assert.equal(queue.resolveFromNotification({}, "t1"), false);
  assert.equal(queue.count("t1"), 2);

  // Resolving by explicit requestId removes only that entry.
  assert.equal(queue.resolveFromNotification({ requestId: "req-104" }, "t1"), true);
  assert.equal(queue.count("t1"), 1);
  assert.equal(queue.current("t1")?.id, 101);

  // Clearing t1 leaves t2 intact.
  assert.equal(queue.clearThread("t1"), 1);
  assert.equal(queue.count("t1"), 0);
  assert.equal(queue.count("t2"), 1);
});

test("createCodexApprovalQueue drops late enqueue for a request already resolved before enqueue", () => {
  const queue = createCodexApprovalQueue();
  const seq = queue.reserve("req-early");
  assert.ok(seq > 0);
  queue.resolve("req-early");

  const result = queue.enqueue(
    { id: "req-early", method: "item/commandExecution/requestApproval", params: { command: "ls" } },
    { threadId: "t1", seq }
  );
  assert.equal(result.enqueued, false);
  assert.equal(result.reason, "already_resolved");
  assert.equal(queue.size(), 0);
});

test("Codex UI normal single-approval flow responds and returns to running", async t => {
  const { document, eventSource, approvalPosts } = await uiHarness(t);
  const approval = document.getElementById("cxApproval");
  const acceptBtn = document.getElementById("cxAcceptApproval");

  eventSource.emit("server-request", {
    id: "single-1",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, turnId: "turn-1", command: "git status" }
  });
  await settleAll();

  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "single-1");
  assert.equal(approval.dataset.pendingCount, "1");
  assert.match(document.getElementById("cxApprovalDetail").textContent, /git status/);

  acceptBtn.click();
  await settleAll();

  assert.deepEqual(approvalPosts, [{ id: "single-1", decision: "accept" }]);
  assert.equal(approval.classList.contains("hidden"), true);
  assert.equal(approval.dataset.pendingCount, "0");
});

test("Codex UI queues multiple concurrent approvals in order and responds to each ID individually", async t => {
  const { document, eventSource, approvalPosts } = await uiHarness(t);
  const approval = document.getElementById("cxApproval");
  const eyebrow = document.querySelector(".cx-approval-eyebrow");
  const detail = document.getElementById("cxApprovalDetail");
  const acceptBtn = document.getElementById("cxAcceptApproval");
  const denyBtn = document.getElementById("cxDenyApproval");

  eventSource.emit("server-request", {
    id: "req-1",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, turnId: "turn-1", command: "echo first" }
  });
  eventSource.emit("server-request", {
    id: "req-2",
    method: "item/fileChange/requestApproval",
    params: { threadId: threadA.id, turnId: "turn-1", grantRoot: "/workspace/project/src" }
  });
  await settleAll();

  // First request stays active; second request is queued without overwriting the first.
  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "req-1");
  assert.equal(approval.dataset.pendingCount, "2");
  assert.match(eyebrow.textContent, /\(1\/2\)/);
  assert.match(detail.textContent, /echo first/);

  acceptBtn.click();
  await settleAll();

  // Answering req-1 advances immediately to req-2.
  assert.deepEqual(approvalPosts, [{ id: "req-1", decision: "accept" }]);
  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "req-2");
  assert.equal(approval.dataset.pendingCount, "1");
  assert.doesNotMatch(eyebrow.textContent, /\(1\/2\)/);
  assert.match(detail.textContent, /\/workspace\/project\/src/);

  denyBtn.click();
  await settleAll();

  assert.deepEqual(approvalPosts, [
    { id: "req-1", decision: "accept" },
    { id: "req-2", decision: "decline" }
  ]);
  assert.equal(approval.classList.contains("hidden"), true);
  assert.equal(approval.dataset.pendingCount, "0");
});

test("Codex UI does not lose a new approval that arrives while an earlier response is in flight", async t => {
  const firstPost = deferred();
  const { document, eventSource, approvalPosts } = await uiHarness(t, {
    onApprovalPost: (body, ok) => {
      if (body.id === "inflight-1") {
        return firstPost.promise.then(() => ok({ ok: true }));
      }
      return Promise.resolve(ok({ ok: true }));
    }
  });
  const approval = document.getElementById("cxApproval");
  const acceptBtn = document.getElementById("cxAcceptApproval");
  const denyBtn = document.getElementById("cxDenyApproval");

  eventSource.emit("server-request", {
    id: "inflight-1",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "npm test" }
  });
  await settleAll();

  acceptBtn.click();
  await settleAll(4);
  assert.equal(acceptBtn.disabled, true);
  assert.equal(approval.dataset.requestId, "inflight-1");

  // Second request arrives while first POST is still pending.
  eventSource.emit("server-request", {
    id: "inflight-2",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "npm run lint" }
  });
  await settleAll();

  // First request stays locked on screen; second is queued behind it.
  assert.equal(approval.dataset.requestId, "inflight-1");
  assert.equal(approval.dataset.pendingCount, "2");
  assert.equal(acceptBtn.disabled, true);

  // Completing the first POST must not wipe out inflight-2.
  firstPost.resolve();
  await settleAll();

  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "inflight-2");
  assert.equal(approval.dataset.pendingCount, "1");
  assert.equal(acceptBtn.disabled, false);

  denyBtn.click();
  await settleAll();

  assert.deepEqual(approvalPosts, [
    { id: "inflight-1", decision: "accept" },
    { id: "inflight-2", decision: "decline" }
  ]);
  assert.equal(approval.classList.contains("hidden"), true);
});

test("Codex UI handles per-ID serverRequest/resolved and keeps remaining queued approvals", async t => {
  const { document, eventSource } = await uiHarness(t);
  const approval = document.getElementById("cxApproval");

  eventSource.emit("server-request", {
    id: "res-1",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "echo one" }
  });
  eventSource.emit("server-request", {
    id: "res-2",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "echo two" }
  });
  await settleAll();

  assert.equal(approval.dataset.requestId, "res-1");
  assert.equal(approval.dataset.pendingCount, "2");

  // Resolving res-2 removes only res-2; res-1 remains displayed.
  eventSource.emit("notification", {
    method: "serverRequest/resolved",
    params: { threadId: threadA.id, requestId: "res-2" }
  });
  await settleAll();

  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "res-1");
  assert.equal(approval.dataset.pendingCount, "1");

  // Resolving res-1 empties the queue and hides the dialog.
  eventSource.emit("notification", {
    method: "serverRequest/resolved",
    params: { threadId: threadA.id, requestId: "res-1" }
  });
  await settleAll();

  assert.equal(approval.classList.contains("hidden"), true);
  assert.equal(approval.dataset.pendingCount, "0");
});

test("Codex UI preserves both approvals when async safety checks resolve out of order", async t => {
  const gateA = deferred();
  const { document, eventSource, approvalPosts } = await uiHarness(t, {
    recordAgentAction: async input => {
      if (input?.action === "cmd-a") await gateA.promise;
      return null;
    }
  });
  const approval = document.getElementById("cxApproval");
  const acceptBtn = document.getElementById("cxAcceptApproval");

  eventSource.emit("server-request", {
    id: "race-a",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "cmd-a" }
  });
  eventSource.emit("server-request", {
    id: "race-b",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "cmd-b" }
  });
  await settleAll();

  // race-b finished first and is shown; releasing race-a must not silently swap race-b out or lose race-a.
  assert.equal(approval.dataset.requestId, "race-b");
  gateA.resolve();
  await settleAll();

  assert.equal(approval.dataset.requestId, "race-b");
  assert.equal(approval.dataset.pendingCount, "2");

  acceptBtn.click();
  await settleAll();
  assert.equal(approval.dataset.requestId, "race-a");

  acceptBtn.click();
  await settleAll();
  assert.deepEqual(approvalPosts, [
    { id: "race-b", decision: "accept" },
    { id: "race-a", decision: "accept" }
  ]);
  assert.equal(approval.classList.contains("hidden"), true);
});

test("Codex UI keeps failed approval pending for retry without losing queued requests", async t => {
  let failOnce = true;
  const { document, eventSource, approvalPosts } = await uiHarness(t, {
    onApprovalPost: (body, ok) => {
      if (body.id === "retry-1" && failOnce) {
        failOnce = false;
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: "temporary error" }) });
      }
      return Promise.resolve(ok({ ok: true }));
    }
  });
  const approval = document.getElementById("cxApproval");
  const acceptBtn = document.getElementById("cxAcceptApproval");

  eventSource.emit("server-request", {
    id: "retry-1",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "echo retry" }
  });
  eventSource.emit("server-request", {
    id: "retry-2",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "echo next" }
  });
  await settleAll();

  acceptBtn.click();
  await settleAll();

  // Failed request stays active with buttons re-enabled, and retry-2 remains queued.
  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "retry-1");
  assert.equal(approval.dataset.pendingCount, "2");
  assert.equal(acceptBtn.disabled, false);

  // Retry succeeds and advances to retry-2.
  acceptBtn.click();
  await settleAll();
  assert.equal(approval.dataset.requestId, "retry-2");
  assert.equal(approval.dataset.pendingCount, "1");

  acceptBtn.click();
  await settleAll();
  assert.deepEqual(approvalPosts, [
    { id: "retry-1", decision: "accept" },
    { id: "retry-1", decision: "accept" },
    { id: "retry-2", decision: "accept" }
  ]);
  assert.equal(approval.classList.contains("hidden"), true);
});

test("Codex UI keeps approval pending when server returns 409 duplicate with unknown outcome", async t => {
  const { document, eventSource, approvalPosts } = await uiHarness(t, {
    onApprovalPost: () => Promise.resolve({
      ok: false,
      status: 409,
      json: async () => ({
        error: "Duplicate operation suppressed; previous outcome is unknown",
        duplicate: true,
        outcome: "unknown"
      })
    })
  });
  const approval = document.getElementById("cxApproval");
  const acceptBtn = document.getElementById("cxAcceptApproval");

  eventSource.emit("server-request", {
    id: "dup-1",
    method: "item/commandExecution/requestApproval",
    params: { threadId: threadA.id, command: "echo dup" }
  });
  await settleAll();

  acceptBtn.click();
  await settleAll();

  // Duplicate 409 with unknown outcome must not drop the approval request;
  // it stays pending until serverRequest/resolved confirms completion.
  assert.deepEqual(approvalPosts, [{ id: "dup-1", decision: "accept" }]);
  assert.equal(approval.classList.contains("hidden"), false);
  assert.equal(approval.dataset.requestId, "dup-1");
  assert.equal(approval.dataset.pendingCount, "1");
  assert.equal(acceptBtn.disabled, false);

  eventSource.emit("notification", {
    method: "serverRequest/resolved",
    params: { threadId: threadA.id, requestId: "dup-1" }
  });
  await settleAll();

  assert.equal(approval.classList.contains("hidden"), true);
  assert.equal(approval.dataset.pendingCount, "0");
});

test("CodexBridge tracks multiple concurrent approval requests by ID and responds independently", async () => {
  const child = fakeChild();
  const sent = [];
  child.stdin.on("data", chunk => {
    for (const line of chunk.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      sent.push(msg);
      if (msg.method === "initialize") {
        child.stdout.write(`${JSON.stringify({ id: msg.id, result: { version: "1.0.0" } })}\n`);
      }
    }
  });

  const bridge = new CodexBridge({
    prepareCli: async () => ({ resolvedPath: "codex" }),
    spawnImpl: () => child
  });
  const received = [];
  bridge.on("server-request", req => received.push(req));

  await bridge.start();

  child.stdout.write(`${JSON.stringify({
    id: 101,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "t-1", command: "echo 1" }
  })}\n`);
  child.stdout.write(`${JSON.stringify({
    id: "req-102",
    method: "item/fileChange/requestApproval",
    params: { threadId: "t-1", grantRoot: "/workspace" }
  })}\n`);
  await settleAll();

  assert.equal(received.length, 2);
  assert.equal(bridge.serverRequests.size, 2);
  assert.equal(bridge.isBusy(), true);

  // Respond out-of-order: req-102 first, then 101.
  await bridge.respondApproval("req-102", "decline");
  assert.equal(bridge.serverRequests.size, 1);
  assert.equal(bridge.isBusy(), true);

  // Double-responding to req-102 fails without disturbing 101.
  assert.throws(() => bridge.respondApproval("req-102", "accept"), /no longer pending/);
  assert.equal(bridge.serverRequests.size, 1);

  await bridge.respondApproval(101, "accept");
  assert.equal(bridge.serverRequests.size, 0);
  assert.equal(bridge.isBusy(), false);

  const replies = sent.filter(m => "result" in m);
  assert.deepEqual(replies, [
    { id: "req-102", result: { decision: "decline" } },
    { id: 101, result: { decision: "accept" } }
  ]);

  bridge.close();
});
