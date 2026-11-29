// Sign-in history kept in DevMoter Base. Base being down never blocks sign-in:
// writes are best effort and reads report the history as unavailable.
const TABLE = "devmoter_auth_events";
const METHODS = new Set(["local", "github", "microsoft", "passkey", "paired-device"]);
const OUTCOMES = new Set(["success", "failure", "locked"]);
const DAY_MS = 24 * 60 * 60 * 1000;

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
  const target = baseAuditTarget(url, database || "app");
  let ready = null;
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
    enabled: Boolean(target),
    async record({ method, outcome, local }) {
      if (!target || !METHODS.has(method) || !OUTCOMES.has(outcome)) return;
      try {
        await ensureTable();
        await query(`INSERT INTO ${TABLE} (at, method, outcome, source) VALUES (?1, ?2, ?3, ?4)`, [now(), method, outcome, local ? "local" : "remote"]);
      } catch (error) { onError(error); }
    },
    async history({ limit = 20 } = {}) {
      if (!target) return { enabled: false };
      try {
        await ensureTable();
        const since = now() - DAY_MS;
        const result = await query(
          `SELECT at, method, outcome, source FROM ${TABLE} ORDER BY id DESC LIMIT ?1; ` +
          `SELECT SUM(CASE WHEN outcome = 'failure' THEN 1 ELSE 0 END) AS failures, SUM(CASE WHEN outcome = 'locked' THEN 1 ELSE 0 END) AS locks FROM ${TABLE} WHERE at >= ?2`,
          [Math.max(1, Math.min(100, Number(limit) || 20)), since]
        );
        const [events, totals] = result?.results || [];
        return {
          enabled: true, available: true,
          events: (events?.rows || []).map(row => ({ at: Number(row.at), method: String(row.method), outcome: String(row.outcome), source: String(row.source) })),
          last24h: { failures: Number(totals?.rows?.[0]?.failures || 0), locks: Number(totals?.rows?.[0]?.locks || 0) }
        };
      } catch (error) { onError(error); return { enabled: true, available: false }; }
    }
  };
}
