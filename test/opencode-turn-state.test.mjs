import test from "node:test";
import assert from "node:assert/strict";
import {
  classifySubmissionError,
  latestTurnIdle,
  reconcileSubmissionState,
  shouldKeepAwaitingReply
} from "../src/opencode-turn-state.mjs";

const previousTurn = [
  { type: "user", text: "hi" },
  { type: "assistant", content: [{ type: "text", text: "hello" }] },
  { type: "idle", outcome: "completed" }
];

test("previous turn's idle does not end a just-sent prompt (reply-missing repro)", () => {
  // Context polled right after sending, before OpenCode reports the session busy.
  const list = [...previousTurn, { type: "user", text: "next" }];
  assert.equal(latestTurnIdle(list), null);
  assert.equal(shouldKeepAwaitingReply({ awaitingUntil: 10_000, now: 1_000, turnIdle: null, busy: false }), true);
});

test("idle of the latest turn finishes the run", () => {
  const list = [...previousTurn, { type: "user", text: "next" }, { type: "assistant", content: [] }, { type: "idle", outcome: "completed" }];
  assert.equal(latestTurnIdle(list)?.type, "idle");
  assert.equal(shouldKeepAwaitingReply({ awaitingUntil: 10_000, now: 1_000, turnIdle: list.at(-1), busy: false }), false);
});

test("awaiting expires and busy always keeps running", () => {
  assert.equal(shouldKeepAwaitingReply({ awaitingUntil: 10, now: 20, turnIdle: null, busy: false }), false);
  assert.equal(shouldKeepAwaitingReply({ awaitingUntil: NaN, now: 0, turnIdle: null, busy: true }), true);
  assert.equal(latestTurnIdle(previousTurn)?.type, "idle");
});

test("classifySubmissionError separates failed rejections from unknown outcomes", () => {
  assert.equal(classifySubmissionError({ status: 400 }), "failed");
  assert.equal(classifySubmissionError({ status: 409 }), "failed");
  assert.equal(classifySubmissionError({ status: 500 }), "unknown");
  assert.equal(classifySubmissionError({ status: 503 }), "unknown");
  assert.equal(classifySubmissionError({ outcome: "unknown" }), "unknown");
  assert.equal(classifySubmissionError({ name: "AbortError" }), "unknown");
  assert.equal(classifySubmissionError(new Error("timeout", { cause: new Error("net") })), "unknown");
  assert.equal(classifySubmissionError(new Error("invalid prompt")), "failed");
});

test("reconcileSubmissionState keeps sending/accepted distinct from execution state", () => {
  assert.equal(reconcileSubmissionState({ submissionState: "sending", executionState: "running" }), "sending");
  assert.equal(reconcileSubmissionState({ submissionState: "accepted", executionState: "running" }), "running");
  assert.equal(reconcileSubmissionState({ submissionState: "unknown", executionState: "running" }), "running");
  assert.equal(reconcileSubmissionState({ submissionState: "sending", executionState: "idle" }), "sending");
  assert.equal(reconcileSubmissionState({ submissionState: "accepted", executionState: "idle" }), "accepted");
  assert.equal(reconcileSubmissionState({ submissionState: "running", executionState: "completed" }), "idle");
  assert.equal(reconcileSubmissionState({ submissionState: "unknown", executionState: "idle" }), "idle");
  assert.equal(reconcileSubmissionState({ submissionState: "failed", executionState: "failed" }), "failed");
});
