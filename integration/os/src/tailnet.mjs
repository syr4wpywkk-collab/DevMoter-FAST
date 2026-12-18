import { isIP } from 'node:net';

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const TAILNET_OIDC_PRODUCTS = Object.freeze([
  'home',
  'fast',
  'agent',
  'connect',
  'wrapper',
  'terminal',
  'browser',
  'knowledge',
  'git',
  'office',
  'base',
  'vault',
]);

/**
 * Extracts the tailnet suffix (`.<tailnet>.ts.net`) from a MagicDNS hostname
 * (`<node>.<tailnet>.ts.net`). Returns null for non-tailnet, IP, or malformed hosts.
 */
export function tailnetSuffixOfHost(host) {
  if (typeof host !== 'string') return null;
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (!h || h.length > 253 || isIP(h) !== 0 || !h.endsWith('.ts.net')) return null;
  const labels = h.split('.');
  if (labels.length < 4 || labels[labels.length - 2] !== 'ts' || labels[labels.length - 1] !== 'net') {
    return null;
  }
  if (!labels.every((l) => DNS_LABEL_RE.test(l))) return null;
  const dot = h.indexOf('.');
  return dot > 0 ? h.slice(dot) : null;
}

export function isTailnetHost(host) {
  return tailnetSuffixOfHost(host) !== null;
}

/**
 * Normalizes a strict Tailscale HTTPS origin (`https://<node>.<tailnet>.ts.net[:port]`).
 * Rejects http://, paths, query/hash, userinfo, non-ts.net hosts, and cross-tailnet origins.
 */
export function normalizeTailnetHttpsOrigin(raw, { expectedSuffix = null } = {}) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (parsed.port === '0') return null;
    const suffix = tailnetSuffixOfHost(parsed.hostname);
    if (!suffix) return null;
    if (expectedSuffix && suffix !== expectedSuffix) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Normalizes an incoming HTTP Host header for HTTPS comparison (lowercased, `:443` stripped).
 */
export function normalizeHttpsHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || /[\/\\@\s?#]/.test(trimmed)) return null;
  try {
    const u = new URL(`https://${trimmed}`);
    if (u.port === '0') return null;
    return u.host;
  } catch {
    return null;
  }
}

function parseProductOriginMap(raw) {
  const entries = new Map();
  const seen = new Set();
  const duplicates = new Set();
  const invalidEntries = [];
  if (typeof raw !== 'string' || !raw.trim()) {
    return { entries, duplicates: [], invalidEntries };
  }
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) {
      invalidEntries.push(trimmed);
      continue;
    }
    const id = trimmed.slice(0, eq).trim().toLowerCase();
    const val = trimmed.slice(eq + 1).trim();
    if (!id) {
      invalidEntries.push(trimmed);
      continue;
    }
    if (!val) {
      invalidEntries.push(trimmed);
    }
    if (seen.has(id)) {
      duplicates.add(id);
      entries.delete(id);
      continue;
    }
    seen.add(id);
    if (val) {
      entries.set(id, val);
    }
  }
  return { entries, duplicates: [...duplicates], invalidEntries };
}

/**
 * Parses and validates Tailscale HTTPS SSO configuration from environment variables.
 * Fail-closed: invalid origins, non-HTTPS URLs, duplicate entries, or cross-tailnet
 * mismatches are excluded from resolved origins and reported in `errors`.
 */
export function parseTailnetSsoConfig(env = process.env) {
  const errors = [];
  const rawTailnetHost = String(env?.DEVMOTER_TAILNET_HOST ?? '').trim().toLowerCase().replace(/\.$/, '');
  let expectedSuffix = null;
  let validTailnetHost = null;
  if (rawTailnetHost) {
    expectedSuffix = tailnetSuffixOfHost(rawTailnetHost);
    if (!expectedSuffix) {
      errors.push({
        code: 'invalid_tailnet_host',
        message: `DEVMOTER_TAILNET_HOST "${rawTailnetHost}" is not a valid <node>.<tailnet>.ts.net hostname`,
      });
    } else {
      validTailnetHost = rawTailnetHost;
    }
  }

  const rawMap = String(env?.DEVMOTER_TAILNET_PRODUCT_HTTPS_ORIGINS ?? '').trim();
  const parsedMap = parseProductOriginMap(rawMap);
  for (const dup of parsedMap.duplicates) {
    errors.push({
      code: 'duplicate_tailnet_product',
      message: `Duplicate product "${dup}" in DEVMOTER_TAILNET_PRODUCT_HTTPS_ORIGINS`,
    });
  }
  for (const bad of parsedMap.invalidEntries) {
    errors.push({
      code: 'malformed_tailnet_entry',
      message: `Malformed entry "${bad}" in DEVMOTER_TAILNET_PRODUCT_HTTPS_ORIGINS`,
    });
  }

  const rawSaOrigin =
    String(env?.DEVMOTER_TAILNET_SECURITY_AGENT_ORIGIN ?? '').trim() ||
    parsedMap.entries.get('security-agent') ||
    '';

  let securityAgentOrigin = null;
  if (rawSaOrigin) {
    const normalized = normalizeTailnetHttpsOrigin(rawSaOrigin, { expectedSuffix });
    if (!normalized) {
      errors.push({
        code: 'invalid_tailnet_security_agent_origin',
        message: `Tailscale Security Agent origin "${rawSaOrigin}" must be a valid same-tailnet HTTPS origin`,
      });
    } else if (!rawTailnetHost || expectedSuffix) {
      securityAgentOrigin = normalized;
      expectedSuffix = expectedSuffix ?? tailnetSuffixOfHost(new URL(normalized).hostname);
    }
  }

  const productOrigins = new Map();
  const seenAnyProductRaw = [];
  for (const productId of TAILNET_OIDC_PRODUCTS) {
    const upper = productId.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const raw =
      String(env?.[`DEVMOTER_TAILNET_${upper}_ORIGIN`] ?? '').trim() ||
      (productId === 'home' ? String(env?.DEVMOTER_TAILNET_AUTH_HOME_ORIGIN ?? '').trim() : '') ||
      parsedMap.entries.get(productId) ||
      '';
    if (!raw) continue;
    seenAnyProductRaw.push(productId);
    const normalized = normalizeTailnetHttpsOrigin(raw, { expectedSuffix });
    if (!normalized) {
      errors.push({
        code: 'invalid_tailnet_product_origin',
        message: `Tailscale origin for "${productId}" ("${raw}") must be a valid same-tailnet HTTPS origin`,
      });
      continue;
    }
    if (!rawTailnetHost || expectedSuffix) {
      productOrigins.set(productId, normalized);
      expectedSuffix = expectedSuffix ?? tailnetSuffixOfHost(new URL(normalized).hostname);
    }
  }

  if (productOrigins.size > 0 && !securityAgentOrigin) {
    errors.push({
      code: 'missing_tailnet_security_agent_origin',
      message: 'Tailscale product origins are configured without a valid Tailscale Security Agent origin (DEVMOTER_TAILNET_SECURITY_AGENT_ORIGIN or security-agent=... in DEVMOTER_TAILNET_PRODUCT_HTTPS_ORIGINS)',
    });
  }

  const configured = Boolean(rawTailnetHost || rawSaOrigin || rawMap || seenAnyProductRaw.length > 0);
  return {
    configured,
    tailnetHost: validTailnetHost,
    tailnetSuffix: expectedSuffix,
    securityAgentOrigin,
    productOrigins,
    errors,
  };
}
