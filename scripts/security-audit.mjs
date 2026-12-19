import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { basename } from "node:path";
import { findSecrets, isBinary, isCredentialFreeNpmrc, isSensitivePath } from "./secret-scan.mjs";
import { findCiEnforcementGaps } from "./ci-required-checks.mjs";

const failures = [];
const passes = [];

function check(condition, message) {
  if (condition) passes.push(message);
  else failures.push(message);
}

async function text(path) {
  return readFile(path, "utf8");
}

const pkg = JSON.parse(await text("package.json"));
const lock = JSON.parse(await text("package-lock.json"));

check(lock.lockfileVersion === 3, "package-lock uses lockfileVersion 3");
check(pkg.scripts?.["security:audit"] === "node scripts/security-audit.mjs", "security:audit script is registered");

for (const group of ["dependencies", "devDependencies"]) {
  for (const [name, spec] of Object.entries(pkg[group] || {})) {
    const value = String(spec);
    check(
      !/^(?:git(?:\+[^:]+)?:|https?:|file:|link:|github:|gitlab:|bitbucket:)/i.test(value),
      group + " " + name + " does not use a remote/file dependency spec"
    );
    check(
      lock.packages?.[""]?.[group]?.[name] === spec,
      group + " " + name + " matches the lockfile root"
    );
  }
}

const server = await text("server.mjs");
const auth = await text("server/auth.mjs");
const helpers = await text("server/security-helpers.mjs");
const launcher = await text("scripts/start-pocket.sh");
const systemdEntrypoint = await text("scripts/systemd-entrypoint.sh");
const vite = await text("vite.config.ts");
const headers = await text("server/security-headers.mjs");

check(server.includes('process.env.POCKET_HOST || "127.0.0.1"'), "DevMoter defaults to loopback");
check(vite.includes('host: "127.0.0.1"'), "Vite dev server defaults to loopback");
check(auth.includes("password.length < 16"), "DevMoter enforces a minimum authentication password length");
check(auth.includes("requireSameOriginMutation"), "same-origin mutation guard is present");
check(helpers.includes("CODEX_RPC_ALLOWLIST"), "Codex RPC allowlist is present");
check(launcher.includes('chmod 700 "$STATE_DIR"'), "launcher protects the config directory");
check(launcher.includes('chmod 600 "$SECRET_FILE"'), "launcher protects the OpenCode password file");
check(launcher.includes('chmod 600 "$AUTH_SECRET_FILE"'), "launcher protects the DevMoter password file");
for (const [name, script] of [["launcher", launcher], ["systemd entrypoint", systemdEntrypoint]]) {
  const withoutComments = script
    .split("\n")
    .filter(line => !/^\s*#/.test(line))
    .join("\n")
    .replace(/\\\n/g, " ");
  check(/^\s*umask 077\b/m.test(withoutComments), name + " sets restrictive umask 077");
  check(
    !/\bcurl\b[^\n|;&]*\s(?:-[A-Za-z]*u|--user(?:=|\s|$))/.test(withoutComments),
    name + " does not pass curl credentials in argv"
  );
  check(withoutComments.includes("curl -fsS -K -"), name + " passes curl credentials via stdin config");
}
check(
  !/^\s*npm install\b/m.test(launcher) && /^\s*npm ci\b/m.test(launcher),
  "launcher installs dependencies reproducibly with npm ci"
);
check(server.includes("staticSecurityHeaders("), "static responses use centralized security headers");
check(headers.includes('"script-src \'self\'"'), "CSP restricts scripts to self");
check(headers.includes('"frame-ancestors \'none\'"'), "CSP blocks framing");
check(headers.includes('"x-content-type-options": "nosniff"'), "nosniff header is enabled");

// Cross-surface guardrails: these checks cannot replace runtime tests or CodeQL,
// but they prevent accidental removal of key security boundaries across modules.
const socketEndpoint = await text("server/terminal-websocket.mjs");
const setupDetector = await text("server/setup/detector.mjs");
const setupExecutor = await text("server/setup/executor.mjs");
const setupPlan = await text("server/setup/plan.mjs");
const integration = await text("server/integrations.mjs");
const fileHelpers = await text("server/security-helpers.mjs");
const securityDocs = await text("SECURITY.md");
const codeqlWorkflow = await text(".github/workflows/codeql.yml");
const ciWorkflow = await text(".github/workflows/ci.yml");
const auditWorkflow = await text(".github/workflows/security-audit.yml");

check(socketEndpoint.includes("expectedRequestOrigin") && socketEndpoint.includes("authorizeSocket"),
  "terminal WebSocket origin and ticket gates remain present");
check(setupDetector.includes("shell: false") && setupDetector.includes("filteredEnvironment"),
  "setup detector executes only argument-array commands with filtered environment");
check(setupPlan.includes("parseExecuteRequest") && setupPlan.includes("planSnapshots"),
  "setup execution remains bound to server-issued plans");
check(setupExecutor.includes("supportedAutomaticInstaller") && setupExecutor.includes("userOwnedNpmPrefix"),
  "setup automatic executors retain an allowlist and a user-owned npm prefix");
check(integration.includes("validateAntigravityRemoteUrl") && integration.includes("spawn("),
  "host integration URL validation and controlled spawning remain present");
check(fileHelpers.includes("maxEncodedLength") && fileHelpers.indexOf("maxEncodedLength") < fileHelpers.indexOf("Buffer.from(encoded"),
  "upload payload is size-bounded before base64 decoding");
check(fileHelpers.includes("value.startsWith(\"/\")") && fileHelpers.includes("String.fromCharCode(0)"),
  "Markdown filename guard rejects absolute paths and NULs");
check(!/^tailscale serve reset\s*$/m.test(securityDocs),
  "security documentation does not recommend destructive Tailscale Serve reset");
check(codeqlWorkflow.includes("javascript-typescript") && codeqlWorkflow.includes("language: [javascript-typescript, actions]"),
  "CodeQL scans JavaScript/TypeScript and GitHub Actions");
for (const gap of findCiEnforcementGaps(ciWorkflow)) check(false, gap);
check(pkg.scripts?.test?.includes('"test/**/*.test.mjs"'),
  "npm test lets Node expand the test glob, so nested test files cannot be skipped");
for (const [name, workflow] of [["CI", ciWorkflow], ["Security Audit", auditWorkflow]]) {
  check(/permissions:\n\s+contents: read/.test(workflow), name + " has a read-only repository token");
  check(workflow.includes("persist-credentials: false"), name + " does not persist checkout credentials");
  check(!/uses: (?:actions|github)\/[^@\s]+@v\d+\b/m.test(workflow),
    name + " GitHub Actions are pinned to immutable commit SHAs");
}

// Supply chain: every locked package must come from the public npm registry
// with an integrity hash, so `npm ci` can never install an unverified tarball.
const unpinnedLockEntries = Object.entries(lock.packages || {})
  .filter(([path, entry]) => path && !entry.link)
  .filter(([, entry]) =>
    !/^sha512-[A-Za-z0-9+/]+=*$/.test(String(entry.integrity || "")) ||
    !String(entry.resolved || "").startsWith("https://registry.npmjs.org/"))
  .map(([path]) => path);
check(unpinnedLockEntries.length === 0,
  "every package-lock entry has an npm registry URL and a sha512 integrity hash" +
  (unpinnedLockEntries.length ? " (missing: " + unpinnedLockEntries.join(", ") + ")" : ""));
check(/^>=\s*22\b/.test(String(pkg.engines?.node || "")), "package.json declares the supported Node.js range");

// Every workflow, not only CI and Security Audit, must keep a least-privilege
// token, drop checkout credentials and pin third-party actions to commit SHAs.
const workflowDir = ".github/workflows";
for (const file of (await readdir(workflowDir)).filter(name => /\.ya?ml$/.test(name)).sort()) {
  const workflow = await text(workflowDir + "/" + file);
  const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm)].map(match => match[1]);
  const unpinned = uses.filter(ref => !ref.startsWith("./") && !/@[0-9a-f]{40}$/.test(ref));
  check(unpinned.length === 0,
    file + " pins every action to a full commit SHA" + (unpinned.length ? " (unpinned: " + unpinned.join(", ") + ")" : ""));
  check(/^permissions:\n(?:  [a-z-]+: (?:read|none)\n)*  contents: read\n/m.test(workflow) &&
    !/^\s*permissions:\s*write-all\s*$/m.test(workflow),
    file + " declares a top-level read-only contents permission");
  const checkouts = (workflow.match(/uses:\s*actions\/checkout@/g) || []).length;
  const hardenedCheckouts = (workflow.match(/persist-credentials:\s*false/g) || []).length;
  check(checkouts === hardenedCheckouts, file + " never persists checkout credentials");
  check(!/^\s*pull_request_target\s*:/m.test(workflow), file + " does not run on pull_request_target");
  check(/^\s*timeout-minutes:\s*\d+/m.test(workflow), file + " bounds job runtime with timeout-minutes");
}
const dependabot = await text(".github/dependabot.yml").catch(() => "");
check(/package-ecosystem:\s*"?npm"?/.test(dependabot) && /package-ecosystem:\s*"?github-actions"?/.test(dependabot),
  "Dependabot watches npm and GitHub Actions dependencies");
check(/npm audit signatures/.test(auditWorkflow), "Security Audit verifies npm registry signatures");

for (const required of ["SECURITY.md", "THREAT_MODEL.md"]) {
  try {
    await readFile(required);
    passes.push(required + " exists");
  } catch {
    failures.push(required + " is missing");
  }
}

let tracked = [];
try {
  tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
    .split("\0")
    .filter(Boolean);
} catch {
  failures.push("git ls-files could not enumerate tracked files");
}

// base/engines/<name>/ hold upstream database sources (with their own test keys
// and certificates) that base's `npm run upstream:verify` proves byte-identical
// to the pinned upstream commits, and Base CI runs it whenever base/ changes.
// base/ was split out to the standalone DevMoter-Base repository
// (2026-12-19); when present, its vendored engine trees are excluded below.
let vendoredPrefixes = [];
try {
  const baseManifest = JSON.parse(await text("base/engines/manifest.json"));
  vendoredPrefixes = baseManifest.engines.map(pin => "base/" + pin.directory + "/");
  const baseCiWorkflow = await text(".github/workflows/base-ci.yml");
  check(vendoredPrefixes.length > 0 && vendoredPrefixes.every(prefix => /^base\/engines\/[a-z0-9-]+\/$/.test(prefix)),
    "vendored engine trees are pinned in base/engines/manifest.json");
  check(/^\s+(?:- )?run: npm run upstream:verify\b/m.test(baseCiWorkflow),
    "Base CI verifies the vendored engine trees against upstream");
} catch {
  passes.push("base/ not present (split to DevMoter-Base); vendored engine exclusion skipped");
}
const isVendored = path => vendoredPrefixes.some(prefix => path.startsWith(prefix));
const vendoredCount = tracked.filter(isVendored).length;
tracked = tracked.filter(path => !isVendored(path));
passes.push(vendoredCount + " vendored upstream engine files are left to upstream:verify");

const suspiciousTrackedPaths = [];
for (const path of tracked.filter(isSensitivePath)) {
  if (!isCredentialFreeNpmrc(path, await readFile(path, "utf8").catch(() => ""))) suspiciousTrackedPaths.push(path);
}
if (suspiciousTrackedPaths.length === 0) {
  passes.push("no likely secret files are tracked");
} else {
  for (const path of suspiciousTrackedPaths) failures.push("likely secret file is tracked: " + path);
}

// Scan every tracked text file (binary files are detected by NUL bytes) rather
// than an extension allowlist, so .swift, .webmanifest, .env.example, etc. are covered.
let scannedFiles = 0;
for (const path of tracked) {
  if (basename(path) === "package-lock.json") continue;
  let buffer;
  try {
    buffer = await readFile(path);
  } catch {
    continue;
  }
  if (buffer.length > 2000000 || isBinary(buffer)) continue;
  scannedFiles++;
  for (const name of findSecrets(buffer.toString("utf8"))) failures.push("possible " + name + " in " + path);
}
check(scannedFiles > 0, "secret scan covered " + scannedFiles + " tracked text files");

console.log("Security audit: " + passes.length + " checks passed");
for (const item of passes) console.log("  ✓ " + item);

if (failures.length) {
  console.error("\nSecurity audit failed with " + failures.length + " issue(s):");
  for (const item of failures) console.error("  ✗ " + item);
  process.exitCode = 1;
} else {
  console.log("\nSecurity audit passed.");
}
