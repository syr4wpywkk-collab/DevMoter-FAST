export interface SendOperationPayload {
  sessionId?: string;
  text?: string;
  agent?: string;
  model?: string;
}

export interface PendingSendOperationState {
  fingerprint: string;
  operationId: string;
}

export interface PendingSendOperation {
  resolve(payload: SendOperationPayload): string;
  clear(): void;
  current(): PendingSendOperationState | null;
}

export function createPendingSendOperation(
  generateId?: () => string
): PendingSendOperation;

export function fingerprintSendPayload(payload?: SendOperationPayload): string;
