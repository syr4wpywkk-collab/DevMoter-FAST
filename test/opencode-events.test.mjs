import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  mergeOpenCodeStreamText,
  normalizeOpenCodeEvent
} from "../src/opencode-event-compat.mjs";

test("normalizes current OpenCode message.part.updated events", () => {
  const event = normalizeOpenCodeEvent({
    type: "message.part.updated",
    properties: {
      sessionID: "session-1",
      part: {
        id: "part-1",
        messageID: "message-1",
        type: "text",
        text: "Hello"
      }
    }
  });

  assert.equal(event.sessionID, "session-1");
  assert.equal(event.category, "part");
  assert.equal(event.kind, "text");
  assert.equal(event.phase, "updated");
  assert.equal(event.messageID, "message-1");
  assert.equal(event.partID, "part-1");
  assert.equal(mergeOpenCodeStreamText("stale live text", event), "Hello");
});

test("normalizes the session id nested in a v1 message.part.updated part", () => {
  // OpenCode 1.x emits { part, delta? }; the part itself carries sessionID.
  // Without reading it, a delayed event from the previously selected session
  // looks session-less and can render into the newly selected session.
  const event = normalizeOpenCodeEvent({
    type: "message.part.updated",
    properties: {
      part: {
        id: "part-1",
        sessionID: "session-1",
        messageID: "message-1",
        type: "text",
        text: "Hello"
      },
      delta: "Hello"
    }
  });

  assert.equal(event.sessionID, "session-1");
  assert.equal(event.messageID, "message-1");
  assert.equal(event.partID, "part-1");
});

test("normalizes current OpenCode message.part.delta events", () => {
  const event = normalizeOpenCodeEvent({
    type: "message.part.delta",
    data: {
      sessionId: "session-1",
      messageID: "message-1",
      partID: "part-1",
      delta: " world"
    }
  });

  assert.equal(event.category, "part");
  assert.equal(event.phase, "delta");
  assert.equal(event.sessionID, "session-1");
  assert.equal(mergeOpenCodeStreamText("Hello", event), "Hello world");
});

test("normalizes session.status and session.idle execution state", () => {
  assert.equal(
    normalizeOpenCodeEvent({
      type: "session.status",
      properties: { status: { type: "busy" } }
    }).executionState,
    "running"
  );

  assert.equal(
    normalizeOpenCodeEvent({
      type: "session.status",
      properties: { status: { type: "idle" } }
    }).executionState,
    "completed"
  );

  assert.equal(
    normalizeOpenCodeEvent({ type: "session.idle", properties: {} }).executionState,
    "completed"
  );
});

test("surfaces the upstream error while OpenCode 1.x retries a turn", () => {
  // Captured from OpenCode 1.19.5 GET /event with a model whose upstream rejects the key.
  const event = normalizeOpenCodeEvent({
    type: "session.status",
    properties: {
      sessionID: "ses_e6952f09fffeWa0it4Drhh8WF1",
      status: { type: "retry", attempt: 1, message: "Upstream request failed: Invalid credential", next: 1793529290055 }
    }
  });
  assert.equal(event.executionState, "running");
  assert.equal(event.sessionID, "ses_e6952f09fffeWa0it4Drhh8WF1");
  assert.deepEqual(event.retry, { attempt: 1, message: "Upstream request failed: Invalid credential" });
  assert.equal(normalizeOpenCodeEvent({ type: "session.status", properties: { status: { type: "busy" } } }).retry, null);
});

test("keeps compatibility with legacy projected text and reasoning events", () => {
  const textDelta = normalizeOpenCodeEvent({
    type: "session.text.delta",
    properties: {
      assistantMessageID: "assistant-1",
      partID: 2,
      delta: "abc"
    }
  });
  assert.equal(textDelta.kind, "text");
  assert.equal(textDelta.phase, "delta");

  const reasoningEnd = normalizeOpenCodeEvent({
    type: "session.reasoning.ended",
    properties: {
      assistantMessageID: "assistant-1",
      partID: 3,
      text: "done thinking"
    }
  });
  assert.equal(reasoningEnd.kind, "reasoning");
  assert.equal(reasoningEnd.phase, "ended");
  assert.equal(reasoningEnd.text, "done thinking");
});

test("fallback reconciliation replaces persisted context instead of appending duplicate live output", async () => {
  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  const loadContext = source.slice(
    source.indexOf("async function loadContext()"),
    source.indexOf("async function loadLocation()")
  );
  const fallback = source.slice(
    source.indexOf("function startLiveFallback()"),
    source.indexOf("function handleEvent(")
  );

  assert.match(fallback, /await loadContext\(\)/);
  assert.match(loadContext, /transcript\.replaceChildren\(\)/);
  assert.match(loadContext, /clearLiveStreams\(\)/);

  const resetIndex = loadContext.indexOf("transcript.replaceChildren()");
  const renderIndex = loadContext.indexOf("renderMessage(message)");
  assert.ok(resetIndex >= 0 && renderIndex > resetIndex);
});

test("non-text OpenCode part deltas never become assistant text", async () => {
  for (const field of ["state", "state.input", "metadata", "time"]) {
    const event = normalizeOpenCodeEvent({
      type: "message.part.delta",
      properties: {
        sessionID: "session-1",
        messageID: "assistant-1",
        partID: "tool-part-1",
        field,
        delta: '{"command":"private-tool-input"}'
      }
    });

    assert.equal(event.delta, null, field);
    assert.equal(mergeOpenCodeStreamText("visible assistant text", event), "visible assistant text");
  }

  // Both the current text-field schema and field-less legacy payloads remain supported.
  for (const field of ["text", undefined]) {
    const event = normalizeOpenCodeEvent({
      type: "message.part.delta",
      properties: { messageID: "assistant-1", partID: "text-1", field, delta: " world" }
    });
    assert.equal(mergeOpenCodeStreamText("Hello", event), "Hello world");
  }

  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf('if (type === "message.part.delta")'));
  assert.match(handler, /if \(normalized\.delta === null\) \{[\s\S]*?scheduleRefresh\(220\);[\s\S]*?return;/);
});

test("the browser reads canonical events only; OpenCode version names never reach it", async () => {
  // The DevMoter server rewrites both generations' streams (server/opencode-adapter.mjs).
  const asked = normalizeOpenCodeEvent({ type: "question.asked", properties: { id: "que_1", sessionID: "ses_1", questions: [] } });
  assert.equal(asked.type, "question.asked");
  assert.equal(asked.sessionID, "ses_1");
  assert.equal(normalizeOpenCodeEvent({ type: "permission.replied", properties: { sessionID: "ses_1", requestID: "per_1", decision: "once" } }).props.requestID, "per_1");
  assert.equal(normalizeOpenCodeEvent({ type: "session.text.delta", properties: { assistantMessageID: "m", ordinal: 0, delta: "hi" } }).partID, 0);

  for (const file of ["../src/opencode-event-compat.mjs", "../src/opencode.ts", "../src/session-control.ts"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(source, /session\.next\.|permission\.v2\.|question\.v2\.|form\.created|apiGeneration|openCodeGeneration|OPENCODE_API_V|pocket\/runtime|opencode-api-shapes/, file);
  }
});

test("stale OpenCode context loads cannot overwrite the live transcript", async () => {
  const source = await readFile(new URL("../src/opencode.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function loadContext()"), source.indexOf("transcript.replaceChildren();", source.indexOf("async function loadContext()")));
  assert.match(body, /contextRequests\.begin\(\)/);
  assert.match(body, /!contextRequests\.isCurrent\(request\) \|\| activeSession\?\.id !== sessionId\) return;/);
});
