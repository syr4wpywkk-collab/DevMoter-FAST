import { randomUUID } from "node:crypto";

function normalizeId(value) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).trim();
}

function toIdSet(values) {
  if (!values) return null;
  const list = Array.isArray(values) ? values : [values];
  const normalized = list.map(normalizeId).filter(Boolean);
  return normalized.length > 0 ? new Set(normalized) : null;
}

export function extractOpenCodeEventScope(event, meta = {}) {
  const props = event?.properties && typeof event.properties === "object" ? event.properties : {};
  const principalId = normalizeId(
    meta.principalId ??
    event?.principalId ??
    props.principalId ??
    props.info?.principalId
  );
  const projectId = normalizeId(
    meta.projectId ??
    event?.projectId ??
    props.projectId ??
    props.projectID ??
    props.info?.projectID ??
    props.info?.projectId
  );
  const directory = normalizeId(
    meta.directory ??
    event?.directory ??
    props.directory ??
    props.info?.directory
  );
  const sessionId = normalizeId(
    meta.sessionId ??
    props.info?.id ??
    props.sessionID ??
    props.sessionId ??
    props.id
  );
  return { principalId, projectId, directory, sessionId };
}

export function extractCodexThreadId(params = {}) {
  if (!params || typeof params !== "object") return "";
  return normalizeId(
    params.threadId ??
    params.thread_id ??
    params.thread?.id ??
    params.conversationId ??
    params.sessionId
  );
}

export function createSseScope({
  principalId = null,
  allowedSessions = null,
  allowedProjects = null,
  allowedThreads = null,
  isRevoked = null
} = {}) {
  return {
    principalId: normalizeId(principalId) || null,
    allowedSessions: toIdSet(allowedSessions),
    allowedProjects: toIdSet(allowedProjects),
    allowedThreads: toIdSet(allowedThreads),
    revoked: false,
    isRevoked: typeof isRevoked === "function" ? isRevoked : null
  };
}

export function isScopeRevoked(scope) {
  if (!scope) return false;
  if (scope.revoked) return true;
  if (typeof scope.isRevoked === "function") {
    try {
      return Boolean(scope.isRevoked());
    } catch {
      return true;
    }
  }
  return false;
}

export function canDeliverOpenCodeEvent(scope, event, meta = {}) {
  if (!scope) return true;
  if (isScopeRevoked(scope)) return false;

  const { principalId, projectId, directory, sessionId } = extractOpenCodeEventScope(event, meta);

  if (principalId) {
    if (!scope.principalId || scope.principalId !== principalId) {
      return false;
    }
  }

  if (scope.allowedProjects) {
    const projectMatch = (projectId && scope.allowedProjects.has(projectId))
      || (directory && scope.allowedProjects.has(directory));
    if ((projectId || directory) && !projectMatch) {
      return false;
    }
  }

  if (scope.allowedSessions && sessionId && !scope.allowedSessions.has(sessionId)) {
    return false;
  }

  return true;
}

export function canDeliverCodexEvent(scope, eventType, event, meta = {}) {
  if (!scope) return true;
  if (isScopeRevoked(scope)) return false;

  if (eventType !== "notification" && eventType !== "server-request") {
    return true;
  }

  const params = event?.params && typeof event.params === "object" ? event.params : {};
  const principalId = normalizeId(meta.principalId ?? event?.principalId ?? params.principalId);
  if (principalId) {
    if (!scope.principalId || scope.principalId !== principalId) {
      return false;
    }
  }

  const threadId = normalizeId(meta.threadId ?? extractCodexThreadId(params));
  if (scope.allowedThreads) {
    if (eventType === "server-request" && !threadId) {
      return false;
    }
    if (threadId && !scope.allowedThreads.has(threadId)) {
      return false;
    }
  }

  return true;
}

export function createSseSubscriptionManager() {
  const subscriptions = new Map();

  return {
    register({ scope, close, sessionId = null } = {}) {
      const id = randomUUID();
      const entry = {
        id,
        scope: scope || createSseScope(),
        sessionId: normalizeId(sessionId) || null,
        close: typeof close === "function" ? close : () => {}
      };
      subscriptions.set(id, entry);
      return id;
    },
    unregister(id) {
      subscriptions.delete(id);
    },
    revokePrincipal(principalId) {
      const target = normalizeId(principalId);
      if (!target) return 0;
      let count = 0;
      for (const [id, entry] of subscriptions.entries()) {
        if (entry.scope?.principalId === target) {
          entry.scope.revoked = true;
          subscriptions.delete(id);
          try { entry.close(); } catch {}
          count += 1;
        }
      }
      return count;
    },
    revokeSession(sessionId) {
      const target = normalizeId(sessionId);
      if (!target) return 0;
      let count = 0;
      for (const [id, entry] of subscriptions.entries()) {
        const matchesBound = entry.sessionId === target;
        const matchesAllowed = Boolean(entry.scope?.allowedSessions?.has(target));
        if (matchesBound || matchesAllowed) {
          entry.scope.revoked = true;
          subscriptions.delete(id);
          try { entry.close(); } catch {}
          count += 1;
        }
      }
      return count;
    },
    size() {
      return subscriptions.size;
    }
  };
}
