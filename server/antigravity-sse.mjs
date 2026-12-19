/**
 * Owner- and session-scoped SSE broker for Antigravity streams.
 *
 * Ensures that:
 * - Events and snapshots are strictly isolated by (ownerId, sessionId).
 * - Revoked or unauthorized subscribers are disconnected immediately.
 * - Reconnecting clients can replay missed events via Last-Event-ID.
 */

const DEFAULT_REPLAY_LIMIT = 100;

function sessionKey(ownerId, sessionId) {
  return `${String(ownerId)}::${String(sessionId)}`;
}

function formatSseFrame({ id, event, data }) {
  const lines = [];
  if (id !== undefined && id !== null) {
    lines.push(`id: ${id}`);
  }
  if (event) {
    lines.push(`event: ${String(event).replace(/[\r\n]+/g, " ")}`);
  }
  const serialized = typeof data === "string" ? data : JSON.stringify(data ?? {});
  for (const line of serialized.split("\n")) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join("\n")}\n\n`;
}

function parseEventId(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  return Number.isInteger(num) && num >= 0 ? num : null;
}

export function createAntigravitySseBroker({ replayLimit = DEFAULT_REPLAY_LIMIT } = {}) {
  const limit = Math.max(1, Number.isInteger(replayLimit) ? replayLimit : DEFAULT_REPLAY_LIMIT);
  /** @type {Map<string, Set<object>>} */
  const subscribers = new Map();
  /** @type {Map<string, { nextId: number, events: Array<{ id: number, event: string, data: unknown }>, snapshot: unknown }>} */
  const channels = new Map();

  function getOrCreateChannel(key) {
    let channel = channels.get(key);
    if (!channel) {
      channel = { nextId: 1, events: [], snapshot: null };
      channels.set(key, channel);
    }
    return channel;
  }

  function safeWrite(res, chunk) {
    if (!res || res.writableEnded || res.destroyed) return false;
    res.write(chunk);
    return true;
  }

  function safeEnd(res) {
    if (!res || res.writableEnded || res.destroyed) return;
    res.end();
  }

  function removeSubscriber(sub) {
    const set = subscribers.get(sub.key);
    if (set) {
      set.delete(sub);
      if (set.size === 0) subscribers.delete(sub.key);
    }
    if (typeof sub.cleanup === "function") {
      sub.cleanup();
      sub.cleanup = null;
    }
  }

  function disconnectSubscriber(sub, reason = "auth_revoked") {
    if (sub.closed) return;
    sub.closed = true;
    safeWrite(sub.res, formatSseFrame({ event: "auth_revoked", data: { reason } }));
    safeEnd(sub.res);
    removeSubscriber(sub);
  }

  function checkAuthorized(sub) {
    if (sub.closed) return false;
    if (sub.res.writableEnded || sub.res.destroyed) {
      sub.closed = true;
      removeSubscriber(sub);
      return false;
    }
    if (typeof sub.isAuthorized === "function") {
      let ok = false;
      try {
        ok = Boolean(sub.isAuthorized());
      } catch {
        ok = false;
      }
      if (!ok) {
        disconnectSubscriber(sub, "auth_revoked");
        return false;
      }
    }
    return true;
  }

  function subscribe({ ownerId, sessionId, req, res, lastEventId = null, isAuthorized = null }) {
    if (!ownerId || !sessionId) {
      throw new Error("ownerId and sessionId are required for SSE subscription");
    }
    const key = sessionKey(ownerId, sessionId);
    const sub = {
      key,
      ownerId: String(ownerId),
      sessionId: String(sessionId),
      res,
      isAuthorized,
      closed: false,
      cleanup: null
    };

    if (!checkAuthorized(sub)) {
      return { subscribed: false, reason: "unauthorized", close: () => {} };
    }

    let set = subscribers.get(key);
    if (!set) {
      set = new Set();
      subscribers.set(key, set);
    }
    set.add(sub);

    const onClose = () => {
      if (!sub.closed) {
        sub.closed = true;
        removeSubscriber(sub);
      }
    };
    if (req && typeof req.on === "function") req.on("close", onClose);
    if (res && typeof res.on === "function") res.on("close", onClose);
    sub.cleanup = () => {
      if (req && typeof req.off === "function") req.off("close", onClose);
      if (res && typeof res.off === "function") res.off("close", onClose);
    };

    // Replay missed events strictly within this (ownerId, sessionId) channel.
    const channel = channels.get(key);
    const parsedLastId = parseEventId(lastEventId ?? req?.headers?.["last-event-id"]);
    if (channel && parsedLastId !== null) {
      const oldestId = channel.events.length > 0 ? channel.events[0].id : channel.nextId;
      if (parsedLastId < oldestId - 1) {
        safeWrite(res, formatSseFrame({
          id: channel.nextId - 1,
          event: "resync",
          data: {
            reason: "last_event_id_expired",
            snapshot: channel.snapshot
          }
        }));
      } else {
        for (const entry of channel.events) {
          if (entry.id > parsedLastId) {
            if (!checkAuthorized(sub)) break;
            safeWrite(res, formatSseFrame(entry));
          }
        }
      }
    }

    return {
      subscribed: true,
      close: () => {
        if (!sub.closed) {
          sub.closed = true;
          safeEnd(sub.res);
          removeSubscriber(sub);
        }
      }
    };
  }

  function publish({ ownerId, sessionId, event = "message", data = {}, snapshot = undefined }) {
    if (!ownerId || !sessionId) {
      throw new Error("ownerId and sessionId are required to publish SSE event");
    }
    const key = sessionKey(ownerId, sessionId);
    const channel = getOrCreateChannel(key);
    const entry = {
      id: channel.nextId++,
      event,
      data
    };
    channel.events.push(entry);
    if (channel.events.length > limit) {
      channel.events.splice(0, channel.events.length - limit);
    }
    if (snapshot !== undefined) {
      channel.snapshot = snapshot;
    }

    const frame = formatSseFrame(entry);
    const set = subscribers.get(key);
    let delivered = 0;
    if (set) {
      for (const sub of [...set]) {
        if (!checkAuthorized(sub)) continue;
        if (safeWrite(sub.res, frame)) {
          delivered++;
        }
      }
    }
    return { id: entry.id, delivered };
  }

  function getSnapshot({ ownerId, sessionId }) {
    if (!ownerId || !sessionId) return null;
    const channel = channels.get(sessionKey(ownerId, sessionId));
    if (!channel) return null;
    return {
      lastEventId: channel.nextId - 1,
      snapshot: channel.snapshot,
      events: [...channel.events]
    };
  }

  function revokeOwner(ownerId, reason = "auth_revoked") {
    const targetOwner = String(ownerId);
    let count = 0;
    for (const set of [...subscribers.values()]) {
      for (const sub of [...set]) {
        if (sub.ownerId === targetOwner) {
          disconnectSubscriber(sub, reason);
          count++;
        }
      }
    }
    return count;
  }

  function revokeSession(ownerId, sessionId, reason = "auth_revoked") {
    const key = sessionKey(ownerId, sessionId);
    const set = subscribers.get(key);
    if (!set) return 0;
    let count = 0;
    for (const sub of [...set]) {
      disconnectSubscriber(sub, reason);
      count++;
    }
    return count;
  }

  function subscriberCount() {
    let total = 0;
    for (const set of subscribers.values()) {
      total += set.size;
    }
    return total;
  }

  return {
    subscribe,
    publish,
    getSnapshot,
    revokeOwner,
    revokeSession,
    subscriberCount
  };
}
