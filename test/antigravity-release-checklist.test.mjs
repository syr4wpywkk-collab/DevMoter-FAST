import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const checklistPath = path.resolve(
  import.meta.dirname,
  '..',
  'docs',
  'ANTIGRAVITY_ARM64_RELEASE_CHECKLIST.md',
);

test('AG-24 release checklist exists and enforces required release gates', () => {
  const content = fs.readFileSync(checklistPath, 'utf8');

  assert.match(content, /BLOCKED \/ NOT RELEASED/);
  assert.match(content, /AG-01 through AG-23/);
  assert.match(content, /unmodified official runtime/i);
  assert.match(content, /do \*\*not\*\* bundle/i);
  assert.match(content, /Debian ARM64 Chromebook/);
  assert.match(content, /iPhone/);
  assert.match(content, /## Release gates/);
  assert.match(content, /## Rollback procedure/);
  assert.match(content, /## Closure rule/);

  // Every release gate checkbox must remain unchecked until actually verified.
  assert.doesNotMatch(content, /- \[x\]/i);

  // All six real-device matrix rows must be present and pending.
  for (let i = 1; i <= 6; i += 1) {
    const id = `AG24-0${i}`;
    assert.match(content, new RegExp(`\\| ${id} \\| .* \\| Pending \\|`));
  }
});
