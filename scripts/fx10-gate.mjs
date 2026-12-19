import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LEDGER_PATH = path.join(__dirname, "fx10-ledger.json");
export const DEFAULT_PACKAGE_JSON_PATH = path.join(__dirname, "..", "package.json");

export function loadLedger(ledgerPath = DEFAULT_LEDGER_PATH) {
  return JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
}

export function validateLedgerCounts(ledger) {
  const errors = [];
  const counts = { COND: 0, ALT: 0, HOLD: 0, EXCLUDE: 0 };
  const seenIds = new Set();

  for (const entry of ledger.candidates ?? []) {
    if (!entry.id || seenIds.has(entry.id)) {
      errors.push(`Duplicate or missing candidate id: ${String(entry.id)}`);
    } else {
      seenIds.add(entry.id);
    }
    if (entry.status in counts) {
      counts[entry.status] += 1;
    } else {
      errors.push(`Invalid status "${entry.status}" for candidate ${entry.id}`);
    }
    if (!entry.releaseCondition || typeof entry.releaseCondition !== "string") {
      errors.push(`Missing releaseCondition for candidate ${entry.id}`);
    }
  }

  const total = counts.COND + counts.ALT + counts.HOLD + counts.EXCLUDE;
  const expected = ledger.expectedCounts ?? { COND: 12, ALT: 37, HOLD: 1, EXCLUDE: 8, total: 58 };

  for (const key of ["COND", "ALT", "HOLD", "EXCLUDE"]) {
    if (counts[key] !== expected[key]) {
      errors.push(`Expected ${expected[key]} ${key} candidates, got ${counts[key]}`);
    }
  }
  if (total !== expected.total) {
    errors.push(`Expected ${expected.total} total candidates, got ${total}`);
  }

  return { ok: errors.length === 0, counts: { ...counts, total }, errors };
}

export function collectInstalledPackages(pkgJson) {
  return new Set([
    ...Object.keys(pkgJson?.dependencies ?? {}),
    ...Object.keys(pkgJson?.devDependencies ?? {}),
    ...Object.keys(pkgJson?.optionalDependencies ?? {}),
  ]);
}

export function checkPackageJsonAgainstLedger(pkgJson, ledger) {
  const errors = [];
  const installed = collectInstalledPackages(pkgJson);
  const altByCategory = new Map();

  for (const entry of ledger.candidates ?? []) {
    for (const commercialPkg of entry.commercialPackages ?? []) {
      if (installed.has(commercialPkg)) {
        errors.push(`Commercial/cloud package forbidden: "${commercialPkg}" (candidate ${entry.id} ${entry.name})`);
      }
    }

    const matchedPkgs = (entry.packages ?? []).filter((pkg) => installed.has(pkg));
    if (matchedPkgs.length === 0) continue;

    if (entry.status === "ALT") {
      const list = altByCategory.get(entry.category) ?? [];
      list.push(`${entry.id}:${entry.name}`);
      altByCategory.set(entry.category, list);
    }

    const isApproved = entry.approved === true && Boolean(entry.childIssue);
    if (!isApproved) {
      errors.push(
        `Unapproved ${entry.status} candidate "${entry.id} ${entry.name}" detected (${matchedPkgs.join(", ")}). Requires child issue approval and ADR evidence.`,
      );
    }
  }

  for (const [category, alts] of altByCategory.entries()) {
    if (alts.length > 1) {
      errors.push(
        `Simultaneous alternatives forbidden in category "${category}": ${alts.join(", ")}`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

function main() {
  const ledger = loadLedger();
  const ledgerResult = validateLedgerCounts(ledger);
  const pkgJson = JSON.parse(fs.readFileSync(DEFAULT_PACKAGE_JSON_PATH, "utf8"));
  const pkgResult = checkPackageJsonAgainstLedger(pkgJson, ledger);

  const allErrors = [...ledgerResult.errors, ...pkgResult.errors];
  if (allErrors.length > 0) {
    console.error("FX10 gate failed:");
    for (const err of allErrors) {
      console.error(`- ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `FX10 gate passed: COND=${ledgerResult.counts.COND}, ALT=${ledgerResult.counts.ALT}, HOLD=${ledgerResult.counts.HOLD}, EXCLUDE=${ledgerResult.counts.EXCLUDE}, total=${ledgerResult.counts.total}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
