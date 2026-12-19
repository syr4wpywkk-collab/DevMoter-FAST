// OSS adoption ledger, supply-chain, and license enforcement gate (issue #978 / FX01).
// Subordinated to OS common gate #392; does not duplicate CI workflows.

const DEFAULT_ALLOWED_SPDX = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "Unlicense",
  "Python-2.0",
  "PostgreSQL",
  "Zlib",
  "MPL-2.0",
  "BlueOak-1.0.0",
]);

const DEFAULT_FORBIDDEN_PATHS = [
  "node_modules/.bin",
  ".github/workflows",
  "hermes-agent",
  "vendor/proprietary",
];

// Existing packages managed by OS ledger that must not be re-fetched.
export const PROTECTED_OS_PACKAGES = new Set([
  "shadcn",
  "shadcn-ui",
  "@radix-ui",
  "radix-ui",
  "cmdk",
  "playwright",
  "@playwright/test",
]);

export const SCANNER_ROLES = Object.freeze({
  "osv-scanner": "lockfile-vuln",
  grype: "sbom-vuln",
  trivy: "artifact-misconfig-vuln",
  syft: "sbom-generate",
  "cyclonedx-npm": "sbom-npm",
  gitleaks: "secret-scan",
});

const SHA_HEX_RE = /^[0-9a-f]{7,64}$/i;
const SPDX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;

function tokenizeSpdx(expr) {
  const tokens = [];
  const raw = String(expr ?? "").trim();
  if (!raw) return tokens;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    let j = i;
    while (j < raw.length && !/[\s()]/.test(raw[j])) j += 1;
    const word = raw.slice(i, j);
    if (word === "AND" || word === "OR" || word === "WITH") {
      tokens.push({ type: word, value: word });
    } else if (SPDX_ID_RE.test(word)) {
      tokens.push({ type: "ID", value: word });
    } else {
      throw new Error(`invalid SPDX token: ${word}`);
    }
    i = j;
  }
  return tokens;
}

/**
 * Parse an SPDX license expression into an AST.
 * Rejects empty, ambiguous, unbalanced, or invalid expressions.
 */
export function parseSpdxExpression(expr) {
  if (typeof expr !== "string" || !expr.trim()) {
    throw new Error("SPDX expression is missing");
  }
  const tokens = tokenizeSpdx(expr);
  if (tokens.length === 0) throw new Error("SPDX expression is empty");

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parsePrimary() {
    const tok = peek();
    if (!tok) throw new Error("unexpected end of SPDX expression");
    if (tok.type === "(") {
      consume();
      const inner = parseOr();
      if (!peek() || peek().type !== ")") {
        throw new Error("unbalanced parentheses in SPDX expression");
      }
      consume();
      return inner;
    }
    if (tok.type === "ID") {
      const id = consume().value;
      if (peek() && peek().type === "WITH") {
        consume();
        const exc = peek();
        if (!exc || exc.type !== "ID") {
          throw new Error("expected exception identifier after WITH");
        }
        return { type: "WITH", license: id, exception: consume().value };
      }
      return { type: "ID", id };
    }
    throw new Error(`unexpected token in SPDX expression: ${tok.value}`);
  }

  function parseAnd() {
    let left = parsePrimary();
    while (peek() && peek().type === "AND") {
      consume();
      const right = parsePrimary();
      left = { type: "AND", left, right };
    }
    return left;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek() && peek().type === "OR") {
      consume();
      const right = parseAnd();
      left = { type: "OR", left, right };
    }
    return left;
  }

  const ast = parseOr();
  if (pos !== tokens.length) {
    throw new Error(`ambiguous or trailing token in SPDX expression: ${tokens[pos].value}`);
  }
  return ast;
}

/**
 * Evaluate an SPDX expression against an allowed license set.
 * Returns { ok, reason, ast? }.
 */
export function evaluateSpdxPolicy(expr, allowedSet = DEFAULT_ALLOWED_SPDX) {
  let ast;
  try {
    ast = parseSpdxExpression(expr);
  } catch (err) {
    return { ok: false, reason: err.message };
  }

  const allowed = (node) => {
    if (node.type === "ID") return allowedSet.has(node.id);
    if (node.type === "WITH") return allowedSet.has(node.license);
    if (node.type === "AND") return allowed(node.left) && allowed(node.right);
    if (node.type === "OR") return allowed(node.left) || allowed(node.right);
    return false;
  };

  if (!allowed(ast)) {
    return { ok: false, reason: `disallowed SPDX license expression: ${expr}`, ast };
  }
  return { ok: true, reason: null, ast };
}

function isProtectedPackage(name) {
  const pkg = String(name ?? "").toLowerCase();
  if (!pkg) return false;
  if (PROTECTED_OS_PACKAGES.has(pkg)) return true;
  if (pkg.startsWith("@radix-ui/")) return true;
  return false;
}

/**
 * Validate a single OSS adoption ledger entry.
 * Separates candidates (`status: "candidate"`) from adopted entries (`status: "adopted"`).
 */
export function validateLedgerEntry(entry, options = {}) {
  const errors = [];
  const allowedSpdx = options.allowedSpdx ?? DEFAULT_ALLOWED_SPDX;
  const forbiddenPaths = options.forbiddenPaths ?? DEFAULT_FORBIDDEN_PATHS;

  if (!entry || typeof entry !== "object") {
    return { ok: false, errors: ["ledger entry must be an object"] };
  }

  const requiredStrings = [
    "id",
    "canonicalUrl",
    "packageName",
    "version",
    "commitSha",
    "sha256",
    "spdx",
    "rationale",
    "distributionScope",
  ];
  for (const field of requiredStrings) {
    if (typeof entry[field] !== "string" || !entry[field].trim()) {
      errors.push(`${entry.id ?? "unknown"}: missing required field '${field}'`);
    }
  }

  if (entry.commitSha && !SHA_HEX_RE.test(entry.commitSha)) {
    errors.push(`${entry.id ?? "unknown"}: invalid commitSha format`);
  }
  if (entry.sha256 && !/^[0-9a-f]{64}$/i.test(entry.sha256)) {
    errors.push(`${entry.id ?? "unknown"}: invalid sha256 digest`);
  }

  if (entry.status !== "adopted" && entry.status !== "candidate") {
    errors.push(`${entry.id ?? "unknown"}: status must be 'adopted' or 'candidate'`);
  }

  if (entry.status === "adopted") {
    if (typeof entry.approvedBy !== "string" || !entry.approvedBy.trim()) {
      errors.push(`${entry.id ?? "unknown"}: adopted entry requires approvedBy`);
    }
    if (typeof entry.approvedAt !== "string" || Number.isNaN(Date.parse(entry.approvedAt))) {
      errors.push(`${entry.id ?? "unknown"}: adopted entry requires valid approvedAt`);
    }
    if (entry.shaApproved === false) {
      errors.push(`${entry.id ?? "unknown"}: unapproved SHA`);
    }
  }

  if (entry.spdx) {
    const spdxCheck = evaluateSpdxPolicy(entry.spdx, allowedSpdx);
    if (!spdxCheck.ok) {
      errors.push(`${entry.id ?? "unknown"}: ${spdxCheck.reason}`);
    }
  }

  const paths = Array.isArray(entry.paths) ? entry.paths : [];
  for (const p of paths) {
    for (const forbidden of forbiddenPaths) {
      if (String(p).includes(forbidden)) {
        errors.push(`${entry.id ?? "unknown"}: forbidden path '${p}' matches '${forbidden}'`);
      }
    }
  }

  if (entry.refetch === true && isProtectedPackage(entry.packageName)) {
    errors.push(`${entry.id ?? "unknown"}: re-fetching protected OS package '${entry.packageName}' is forbidden`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Validate a vulnerability exception record.
 * Requires expiry in the future, impact, compensatingControl, and independentApprover.
 */
export function validateVulnerabilityException(exc, now = new Date()) {
  const errors = [];
  if (!exc || typeof exc !== "object") {
    return { ok: false, errors: ["exception must be an object"] };
  }
  for (const field of ["id", "impact", "compensatingControl", "independentApprover", "expiresAt"]) {
    if (typeof exc[field] !== "string" || !exc[field].trim()) {
      errors.push(`exception ${exc.id ?? "unknown"}: missing '${field}'`);
    }
  }
  if (exc.expiresAt) {
    const exp = Date.parse(exc.expiresAt);
    if (Number.isNaN(exp)) {
      errors.push(`exception ${exc.id ?? "unknown"}: invalid expiresAt`);
    } else if (exp <= now.getTime()) {
      errors.push(`exception ${exc.id ?? "unknown"}: exception expired`);
    }
  }
  if (exc.requestedBy && exc.independentApprover && exc.requestedBy === exc.independentApprover) {
    errors.push(`exception ${exc.id ?? "unknown"}: approver must be independent of requester`);
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Aggregate scanner outputs into a common structure.
 * Redacts raw secret values from gitleaks findings and fails on scanner error/incomplete runs.
 */
export function aggregateScannerResults(results = []) {
  const errors = [];
  const findings = [];
  const seenTools = new Set();

  for (const res of results) {
    const tool = String(res?.tool ?? "unknown");
    if (seenTools.has(tool)) {
      errors.push(`duplicate scanner role/tool result: ${tool}`);
      continue;
    }
    seenTools.add(tool);

    if (res?.status !== "ok") {
      errors.push(`scanner '${tool}' did not succeed (status=${String(res?.status)})`);
      continue;
    }
    if (res?.partial === true) {
      errors.push(`scanner '${tool}' returned partial/unverified results`);
      continue;
    }

    for (const f of res.findings ?? []) {
      if (tool === "gitleaks") {
        // Never emit raw secret values into logs or reports.
        findings.push({
          tool,
          ruleId: f.ruleId ?? "secret",
          severity: f.severity ?? "high",
          file: f.file ?? "unknown",
          secret: "[REDACTED]",
        });
      } else {
        findings.push({
          tool,
          id: f.id ?? "unknown",
          packageName: f.packageName ?? null,
          severity: f.severity ?? "unknown",
        });
      }
    }
  }

  return { ok: errors.length === 0, errors, findings };
}

/**
 * Evaluate the complete OSS supply-chain and license gate.
 */
export function evaluateOssGate(input = {}) {
  const errors = [];
  const warnings = [];
  const now = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now());
  const allowedSpdx = input.allowedSpdx ?? DEFAULT_ALLOWED_SPDX;
  const forbiddenPaths = input.forbiddenPaths ?? DEFAULT_FORBIDDEN_PATHS;

  const ledger = Array.isArray(input.ledger) ? input.ledger : [];
  const adoptedNames = new Set();
  for (const entry of ledger) {
    const res = validateLedgerEntry(entry, { allowedSpdx, forbiddenPaths });
    if (!res.ok) errors.push(...res.errors);
    if (entry?.status === "adopted" && entry?.packageName) {
      adoptedNames.add(entry.packageName);
    } else if (entry?.status === "candidate") {
      warnings.push(`candidate not adopted: ${entry.id ?? entry.packageName}`);
    }
  }

  // Validate lockfile transitive dependencies against ledger / SPDX policy.
  const lockfilePackages = input.lockfile?.packages ?? {};
  for (const [pkgPath, meta] of Object.entries(lockfilePackages)) {
    if (pkgPath === "") continue;
    const name = meta?.name ?? pkgPath.replace(/^node_modules\//, "");
    if (!meta?.license) {
      errors.push(`lockfile package '${name}': missing license`);
    } else {
      const spdxCheck = evaluateSpdxPolicy(meta.license, allowedSpdx);
      if (!spdxCheck.ok) {
        errors.push(`lockfile package '${name}': ${spdxCheck.reason}`);
      }
    }
    if (meta?.allowed === false) {
      errors.push(`lockfile package '${name}': out-of-policy transitive dependency`);
    }
    if (input.requireLedgerMatch && !adoptedNames.has(name)) {
      errors.push(`lockfile package '${name}': not present in adopted OSS ledger`);
    }
  }

  // Validate SBOM presence and non-empty components.
  if (!input.sbom || !Array.isArray(input.sbom.components) || input.sbom.components.length === 0) {
    errors.push("SBOM is missing or contains no components");
  }

  // Validate scanner results.
  const scanAgg = aggregateScannerResults(input.scannerResults ?? []);
  if (!scanAgg.ok) {
    errors.push(...scanAgg.errors);
  }

  // Validate vulnerability exceptions.
  const exceptions = Array.isArray(input.exceptions) ? input.exceptions : [];
  for (const exc of exceptions) {
    const res = validateVulnerabilityException(exc, now);
    if (!res.ok) errors.push(...res.errors);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      ledgerEntries: ledger.length,
      adoptedCount: adoptedNames.size,
      lockfilePackageCount: Math.max(0, Object.keys(lockfilePackages).length - (lockfilePackages[""] ? 1 : 0)),
      sbomComponentCount: Array.isArray(input.sbom?.components) ? input.sbom.components.length : 0,
      findingCount: scanAgg.findings.length,
      findings: scanAgg.findings,
    },
  };
}
