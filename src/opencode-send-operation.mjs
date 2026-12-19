export function createPendingSendOperation(generateId = defaultOperationId) {
  let pending = null;

  return {
    resolve(payload) {
      const fingerprint = fingerprintSendPayload(payload);
      if (pending && pending.fingerprint === fingerprint) {
        return pending.operationId;
      }
      const operationId = String(generateId());
      pending = { fingerprint, operationId };
      return operationId;
    },
    clear() {
      pending = null;
    },
    current() {
      return pending ? { ...pending } : null;
    }
  };
}

export function fingerprintSendPayload(payload = {}) {
  return JSON.stringify([
    String(payload.sessionId ?? ""),
    String(payload.text ?? ""),
    String(payload.agent ?? ""),
    String(payload.model ?? "")
  ]);
}

function defaultOperationId() {
  return globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
