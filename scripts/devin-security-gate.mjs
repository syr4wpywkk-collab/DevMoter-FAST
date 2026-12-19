import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_TRACKER_PATH = path.resolve(
  'docs/audits/2026-12-03-devin-security-gate.md',
);

const EXPECTED_HIGH = 7;
const EXPECTED_MEDIUM = 5;
const EXPECTED_TOTAL = EXPECTED_HIGH + EXPECTED_MEDIUM;
const CLOSED_STATUSES = new Set(['resolved', 'accepted-risk']);
const PENDING_VALUES = new Set(['', 'pending', 'tbd', 'todo', '-']);

export function parseTrackerTable(markdown) {
  const rows = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('| #')) continue;
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (cells.length !== 8) continue;
    const [id, severity, priority, title, evidence, remediation, tests, status] = cells;
    rows.push({
      id,
      severity,
      priority,
      title,
      evidence,
      remediation,
      tests,
      status,
    });
  }
  return rows;
}

export function evaluateGate(rows) {
  const errors = [];
  const highCount = rows.filter((r) => r.severity === 'High').length;
  const mediumCount = rows.filter((r) => r.severity === 'Medium').length;

  if (rows.length !== EXPECTED_TOTAL) {
    errors.push(`Expected ${EXPECTED_TOTAL} findings, found ${rows.length}`);
  }
  if (highCount !== EXPECTED_HIGH) {
    errors.push(`Expected ${EXPECTED_HIGH} High findings, found ${highCount}`);
  }
  if (mediumCount !== EXPECTED_MEDIUM) {
    errors.push(`Expected ${EXPECTED_MEDIUM} Medium findings, found ${mediumCount}`);
  }

  const blockers = [];
  for (const row of rows) {
    const reasons = [];
    if (!CLOSED_STATUSES.has(row.status.toLowerCase())) {
      reasons.push(`status=${row.status}`);
    }
    if (PENDING_VALUES.has(row.evidence.toLowerCase())) {
      reasons.push('missing evidence');
    }
    if (PENDING_VALUES.has(row.remediation.toLowerCase())) {
      reasons.push('missing remediation');
    }
    if (PENDING_VALUES.has(row.tests.toLowerCase())) {
      reasons.push('missing tests');
    }
    if (reasons.length > 0) {
      blockers.push({ id: row.id, severity: row.severity, reasons });
    }
  }

  const passed = errors.length === 0 && blockers.length === 0;
  return {
    passed,
    counts: { total: rows.length, high: highCount, medium: mediumCount },
    errors,
    blockers,
  };
}

export function checkDevinSecurityGate(filePath = DEFAULT_TRACKER_PATH) {
  const markdown = fs.readFileSync(filePath, 'utf8');
  const rows = parseTrackerTable(markdown);
  return evaluateGate(rows);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const target = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_TRACKER_PATH;
  const result = checkDevinSecurityGate(target);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.passed ? 0 : 1);
}
