export type SubmissionState = "idle" | "sending" | "accepted" | "running" | "failed" | "unknown";

export function latestTurnIdle(list: unknown): any | null;
export function shouldKeepAwaitingReply(input: { awaitingUntil: number; now: number; turnIdle: unknown; busy: boolean }): boolean;
export function classifySubmissionError(error: unknown): "failed" | "unknown";
export function reconcileSubmissionState(input: { submissionState: SubmissionState; executionState: string }): SubmissionState;
