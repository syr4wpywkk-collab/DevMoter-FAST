export type CodexReasoningEffort = { reasoningEffort: string; description?: string };
export type CodexReasoningModel = {
  id: string; model: string; displayName?: string; description?: string;
  isDefault?: boolean; hidden?: boolean; defaultReasoningEffort?: string;
  supportedReasoningEfforts?: CodexReasoningEffort[];
  inputModalities?: string[];
};
export type CodexImageSupport = "supported" | "unsupported" | "unknown";
export function normalizeCodexModels(payload: any): CodexReasoningModel[];
export function fetchAllCodexModels(request: (params: { limit: number; includeHidden: true; cursor?: string }) => Promise<any>, pageSize?: number): Promise<CodexReasoningModel[]>;
export function validateSavedCodexModel(savedModel: string, catalog?: CodexReasoningModel[] | null): { available: boolean; model: string; migrated: boolean };
export function reconcileReasoningMode(savedMode: string, model?: CodexReasoningModel | null): string;
export function reasoningChoices(model?: CodexReasoningModel | null): Array<{ value: string; description: string }>;
export function modelSupportsImageInput(model?: CodexReasoningModel | null): CodexImageSupport;
export function applyReasoningToTurnStart<T extends Record<string, any>>(params: T, mode: string): T & { effort?: string };
