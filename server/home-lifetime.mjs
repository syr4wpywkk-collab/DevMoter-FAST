// Process-local continuation authority; no browser bearer or grant is persisted.
export const HOME_SCOPE = Symbol("verified-home-scope");
const denied = () => Object.assign(new Error("HOME authorization ended"), { status: 403, code: "HOME_AUTHORIZATION_REVOKED" });
const limit = () => Object.assign(new Error("HOME continuation capacity exceeded"), { status: 429 });
export function createHomeLifetimes({ verify, intervalMs = 1000, maxSessions = 128, maxResources = 256, onStopFailure = () => {} }) {
  const scopes = new Map();
  function create(session) {
    const controller = new AbortController(), resources = new Set();
    let timer, flight, stopped = false;
    const release = item => {
      resources.delete(item);
      if (!resources.size) { clearTimeout(timer); timer = undefined; }
    };
    const stopItem = item => {
      if (!item.cancel || item.cancelled) return;
      item.cancelled = true;
      Promise.resolve().then(item.cancel).catch(() => { try { onStopFailure(item.kind); } catch {} }).finally(() => release(item));
    };
    const revoke = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer); timer = undefined;
      controller.abort(denied());
      for (const item of resources) stopItem(item);
    };
    const check = async () => {
      if (stopped) return false;
      if (!flight) flight = Promise.resolve().then(() => verify(session)).then(v => {
        if (v !== true) revoke();
        return v === true && !stopped;
      }, () => { revoke(); return false; }).finally(() => { flight = undefined; });
      return flight;
    };
    const schedule = () => {
      if (stopped || timer || !resources.size) return;
      timer = setTimeout(async () => {
        try {
          if (!await check()) return;
          for (const item of [...resources]) {
            if (stopped) break;
            if (item.done && !item.cancelled && !item.probing) {
              item.probing = true;
              Promise.resolve().then(item.done).then(done => {
                if (done === true && !item.cancelled) release(item);
              }).catch(() => {}).finally(() => { item.probing = false; });
            }
          }
        } finally { timer = undefined; schedule(); }
      }, intervalMs);
      timer.unref?.();
    };
    return {
      get size() { return resources.size; },
      get expiresAt() { return session.expiresAt; },
      get revoked() { return stopped; },
      signal: controller.signal,
      check, revoke,
      async require() { if (!await check()) throw denied(); },
      reserve(kind) {
        if (stopped) throw denied();
        if (resources.size >= maxResources) throw limit();
        const item = { kind, cancel: null, done: null, cancelled: false, probing: false };
        resources.add(item); schedule();
        return {
          bind(cancel, done) {
            if (item.cancel || !resources.has(item)) throw new Error("HOME resource reservation is not active");
            item.cancel = cancel; item.done = done;
            if (stopped) stopItem(item);
          },
          release: () => release(item)
        };
      },
      attach(connection, terminate) {
        const item = this.reserve("connection");
        const releaseConnection = () => {
          item.release();
          connection.off("close", releaseConnection);
          connection.off("finish", releaseConnection);
        };
        connection.once("close", releaseConnection);
        connection.once("finish", releaseConnection);
        item.bind(() => { try { terminate(); } finally { releaseConnection(); } });
        if (connection.destroyed || connection.writableEnded || connection.readyState > 1) releaseConnection();
        return releaseConnection;
      }
    };
  }
  return {
    scope(session) {
      const old = scopes.get(session.id);
      if (old) {
        if (old.revoked) throw denied();
        return old;
      }
      for (const [id, entry] of scopes) if (!entry.size && (entry.revoked || entry.expiresAt <= Date.now())) scopes.delete(id);
      if (scopes.size >= maxSessions) throw limit();
      const scope = create(session); scopes.set(session.id, scope); return scope;
    },
    revoke(id) { scopes.get(id)?.revoke(); },
    close() { for (const scope of scopes.values()) scope.revoke(); }
  };
}
export async function scopedStart(scope, kind, start, stop, done) {
  if (!scope) return start();
  const slot = scope.reserve(kind);
  let result;
  try { await scope.require(); result = await start(); }
  catch (error) { slot.release(); throw error; }
  slot.bind(() => stop(result), done ? () => done(result) : undefined);
  await scope.require();
  return result;
}
export async function verifySocketScope(scope) { return !scope || await scope.check(); }
export function attachSocketScope(scope, socket) {
  if (!scope) return true;
  try { scope.attach(socket, () => socket.terminate()); return true; }
  catch { socket.terminate(); return false; }
}
