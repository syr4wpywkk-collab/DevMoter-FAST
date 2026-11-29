// Sign-in history kept in DevMoter Base. Base being down never blocks sign-in:
// writes are best effort and reads report the history as unavailable.
const TABLE = "devmoter_auth_events";
const METHODS = new Set(["local", "github", "microsoft", "passkey", "paired-device"]);
const OUTCOMES = new Set(["success", "failure", "locked"]);
const DAY_MS = 24 * 60 * 60 * 1000;
// Remote, unauthenticated callers can cause failures, so they may not flood the history.
// Requests from this PC (local recovery, its lockouts) are never dropped.
const MAX_FAILURE_WRITES_PER_MINUTE = 20;

export function baseAuditTarget(url, database = "app") {
  if (!url) return null;
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error("DEVMOTER_BASE_URL is invalid"); }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "::1"].includes(host) ||
      parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new Error("DEVMOTER_BASE_URL must be a loopback http origin, e.g. http://127.0.0.1:8790");
  }
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(database)) throw new Error("DEVMOTER_BASE_DATABASE is invalid");
  return new URL(`/v1/databases/${database}/query`, parsed.origin);
}

export function createAuthAudit({ url = "", apiKey = "", database = "app", fetchImpl = globalThis.fetch, now = Date.now, onError = () => {} } = {}) {
  let target = null;
  try { target = baseAuditTarget(url, database || "app"); }
  catch (error) { onError(error); }
  const configured = Boolean(url);
  let ready = null, failureWindow = 0, failureWrites = 0;
  function failureAllowed() {
    const minute = Math.floor(now() / 60000);
    if (minute !== failureWindow) { failureWindow = minute; failureWrites = 0; }
    return ++failureWrites <= MAX_FAILURE_WRITES_PER_MINUTE;
  }
  async function query(sql, params = []) {
    const headers = { "content-type": "application/json" };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const response = await fetchImpl(target, { method: "POST", headers, redirect: "error", body: JSON.stringify({ sql, params, timeoutMs: 5000 }), signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`DevMoter Base returned HTTP ${response.status}`);
    return response.json();
  }
  function ensureTable() {
    ready ||= query(`CREATE TABLE IF NOT EXISTS ${TABLE} (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, method TEXT NOT NULL, outcome TEXT NOT NULL, source TEXT NOT NULL)`)
      .catch(error => { ready = null; throw error; });
    return ready;
  }
  return {
    enabled: configured,
    async record({ method, outcome, local }) {
      if (!target || !METHODS.has(method) || !OUTCOMES.has(outcome)) return;
      if (outcome !== "success" && !local && !failureAllowed()) return;
      try {
        await ensureTable();
        await query(`INSERT INTO ${TABLE} (at, method, outcome, source) VALUES (?1, ?2, ?3, ?4)`, [now(), method, outcome, local ? "local" : "remote"]);
      } catch (error) { onError(error); }
    },
    async history({ limit = 20 } = {}) {
      if (!configured) return { enabled: false };
      if (!target) return { enabled: true, available: false };
      try {
        await ensureTable();
        const since = now() - DAY_MS;
        // Separate queries: Base leaves out the result of a statement that returned no rows.
        const recent = (await query(`SELECT id, at, method, outcome, source FROM ${TABLE} ORDER BY id DESC LIMIT ?1`, [Math.max(1, Math.min(100, Number(limit) || 20))]))?.results?.[0]?.rows || [];
        // Remote failures can fill the recent list, so this PC's failures and lockouts are always added.
        const local = (await query(`SELECT id, at, method, outcome, source FROM ${TABLE} WHERE source = 'local' AND outcome != 'success' ORDER BY id DESC LIMIT 10`))?.results?.[0]?.rows || [];
        const rows = [...new Map([...recent, ...local].map(row => [Number(row.id), row])).values()].sort((a, b) => Number(b.id) - Number(a.id));
        const totals = (await query(`SELECT COUNT(CASE WHEN outcome = 'failure' THEN 1 END) AS failures, COUNT(CASE WHEN outcome = 'locked' THEN 1 END) AS locks FROM ${TABLE} WHERE at >= ?1`, [since]))?.results?.[0];
        return {
          enabled: true, available: true,
          events: rows.map(row => ({ at: Number(row.at), method: String(row.method), outcome: String(row.outcome), source: String(row.source) })),
          last24h: { failures: Number(totals?.rows?.[0]?.failures || 0), locks: Number(totals?.rows?.[0]?.locks || 0) }
        };
      } catch (error) { onError(error); return { enabled: true, available: false }; }
    }
  };
}
