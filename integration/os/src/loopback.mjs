import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

export function isLoopbackHost(host) {
  if (typeof host !== 'string' || host.trim() === '') return false;
  const bare = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (bare === 'localhost') return true;
  const version = isIP(bare);
  if (version === 4) return bare.split('.').map(Number)[0] === 127;
  return version === 6 && (bare === '::1' || bare === '0:0:0:0:0:0:0:1');
}

export function normalizeLoopbackOrigin(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (!isLoopbackHost(parsed.hostname)) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function readTokenFromEnv(env, directKeys, fileKeys = []) {
  for (const key of directKeys) {
    const val = env?.[key]?.trim();
    if (val) return val;
  }
  for (const key of fileKeys) {
    const filePath = env?.[key]?.trim();
    if (!filePath) continue;
    try {
      const val = readFileSync(filePath, 'utf8').trim();
      if (val) return val;
    } catch {
      // Fail-closed: caller sees empty token and refuses privileged requests.
    }
  }
  return '';
}

export async function fetchJson(url, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 3000,
  } = options;
  const init = {
    method,
    headers: { accept: 'application/json', ...headers },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, init);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data };
}
