import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_TRACKER_PATH,
  checkDevinSecurityGate,
  evaluateGate,
  parseTrackerTable,
} from '../scripts/devin-security-gate.mjs';

test('default tracker lists 7 High and 5 Medium findings and blocks until resolved', () => {
  const result = checkDevinSecurityGate(DEFAULT_TRACKER_PATH);
  assert.deepEqual(result.counts, { total: 12, high: 7, medium: 5 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.passed, false);
  assert.equal(result.blockers.length, 12);
});

test('evaluateGate passes when all 12 findings have evidence, remediation, tests, and closed status', () => {
  const rows = [
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `#${33 + i}`,
      severity: 'High',
      priority: 'P0',
      title: `High item ${i + 1}`,
      evidence: 'commit abc123',
      remediation: 'fixed in PR',
      tests: 'node --test ok',
      status: 'resolved',
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `#${40 + i}`,
      severity: 'Medium',
      priority: 'P1',
      title: `Medium item ${i + 1}`,
      evidence: 'audit report ref',
      remediation: 'risk accepted by owner',
      tests: 'n/a (verified)',
      status: i === 4 ? 'accepted-risk' : 'resolved',
    })),
  ];

  const result = evaluateGate(rows);
  assert.equal(result.passed, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.blockers, []);
});

test('parseTrackerTable extracts rows accurately from markdown table', () => {
  const md = [
    '| ID | Severity | Provisional Priority | Title | Evidence | Remediation | Tests | Status |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    '| #33 | High | P0 | 並列実行時の予算予約 | ref | fix | test | resolved |',
  ].join('\n');

  const rows = parseTrackerTable(md);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    id: '#33',
    severity: 'High',
    priority: 'P0',
    title: '並列実行時の予算予約',
    evidence: 'ref',
    remediation: 'fix',
    tests: 'test',
    status: 'resolved',
  });
});
