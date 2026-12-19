import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OPENCODE_AUDIT_ITEMS,
  evaluateOpenCodeAuditGate,
  containsBase64ImageData,
  assertNoBrowserBase64,
} from '../server/opencode-audit-gate.mjs';

test('OPENCODE_AUDIT_ITEMS tracks all 31 provisional items (#46-#76, 14 High / 17 Medium)', () => {
  assert.equal(OPENCODE_AUDIT_ITEMS.length, 31);

  const ids = OPENCODE_AUDIT_ITEMS.map((item) => item.id).sort((a, b) => a - b);
  const expectedIds = Array.from({ length: 31 }, (_, i) => 46 + i);
  assert.deepEqual(ids, expectedIds);

  const highCount = OPENCODE_AUDIT_ITEMS.filter((i) => i.severity === 'high').length;
  const mediumCount = OPENCODE_AUDIT_ITEMS.filter((i) => i.severity === 'medium').length;
  assert.equal(highCount, 14);
  assert.equal(mediumCount, 17);
});

test('evaluateOpenCodeAuditGate reports not ready while items are pending and ready when resolved', () => {
  const current = evaluateOpenCodeAuditGate();
  assert.equal(current.ready, false);
  assert.equal(current.total, 31);
  assert.equal(current.pending, 31);
  assert.equal(current.highPending, 14);
  assert.equal(current.mediumPending, 17);

  const resolvedAll = OPENCODE_AUDIT_ITEMS.map((item) => ({ ...item, status: 'resolved' }));
  const done = evaluateOpenCodeAuditGate(resolvedAll);
  assert.equal(done.ready, true);
  assert.equal(done.resolved, 31);
  assert.equal(done.pending, 0);
  assert.deepEqual(done.pendingIds, []);
});

test('containsBase64ImageData and assertNoBrowserBase64 reject data:image base64 payloads', () => {
  assert.equal(
    containsBase64ImageData('data:image/png;base64,iVBORw0KGgo='),
    true,
  );
  assert.equal(
    containsBase64ImageData({ parts: [{ type: 'text', text: 'see data:image/jpeg;base64,/9j/4AAQ' }] }),
    true,
  );
  assert.equal(
    containsBase64ImageData({ attachmentId: 'att_123', mime: 'image/png', url: '/api/attachments/att_123' }),
    false,
  );

  // Circular reference safety
  const cyclic = { name: 'ok' };
  cyclic.self = cyclic;
  assert.equal(containsBase64ImageData(cyclic), false);

  assert.throws(
    () => assertNoBrowserBase64({ image: 'data:image/webp;base64,UklGR' }, 'SSE'),
    (err) => err?.code === 'OPENCODE_BASE64_IMAGE_FORBIDDEN' && /SSE/.test(err.message),
  );
  assert.doesNotThrow(() =>
    assertNoBrowserBase64({ text: 'hello world', attachmentId: 'att_1' }, 'prompt'),
  );
});
