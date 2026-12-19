/**
 * Integration gate registry and Base64 image policy guard for OpenCode Audit #1023
 * (migrated from Devmoter-OS#45).
 *
 * Tracks the 31 provisional audit items (#46-#76: 14 High, 17 Medium) and provides
 * lightweight checks to keep Base64 image data out of browser JSON, prompts, logs,
 * SSE payloads, and history records.
 */

export const OPENCODE_AUDIT_ITEMS = Object.freeze([
  // Security (10)
  { id: 46, group: 'security', severity: 'high', title: '認証必須化', status: 'pending' },
  { id: 47, group: 'security', severity: 'high', title: 'API許可リスト', status: 'pending' },
  { id: 48, group: 'security', severity: 'high', title: '所有者認可', status: 'pending' },
  { id: 49, group: 'security', severity: 'high', title: 'SSE認可', status: 'pending' },
  { id: 50, group: 'security', severity: 'high', title: 'HTML安全化', status: 'pending' },
  { id: 51, group: 'security', severity: 'high', title: '容量制限', status: 'pending' },
  { id: 52, group: 'security', severity: 'medium', title: '添付割当とTTL', status: 'pending' },
  { id: 53, group: 'security', severity: 'medium', title: '実形式検証', status: 'pending' },
  { id: 54, group: 'security', severity: 'medium', title: 'SSE切断解放', status: 'pending' },
  { id: 55, group: 'security', severity: 'medium', title: '重複防止', status: 'partial', module: 'server/opencode-idempotency.mjs' },

  // Model selection / Free-only (5)
  { id: 56, group: 'model-free', severity: 'high', title: '無課金保証', status: 'partial', module: 'server/opencode-free-only.mjs' },
  { id: 57, group: 'model-free', severity: 'high', title: '料金情報保持', status: 'pending' },
  { id: 58, group: 'model-free', severity: 'medium', title: '無料優先', status: 'pending' },
  { id: 59, group: 'model-free', severity: 'medium', title: '設定復元', status: 'pending' },
  { id: 60, group: 'model-free', severity: 'medium', title: 'モデル再検証', status: 'pending' },

  // Image sending (3)
  { id: 61, group: 'image-send', severity: 'high', title: 'ネイティブ画像入力', status: 'pending' },
  { id: 62, group: 'image-send', severity: 'medium', title: '画像能力確認', status: 'pending' },
  { id: 63, group: 'image-send', severity: 'medium', title: '部分失敗管理', status: 'pending' },

  // Message sending (8)
  { id: 64, group: 'message-send', severity: 'high', title: '文章保全', status: 'pending' },
  { id: 65, group: 'message-send', severity: 'high', title: '添付保全', status: 'pending' },
  { id: 66, group: 'message-send', severity: 'medium', title: '二重送信防止', status: 'pending' },
  { id: 67, group: 'message-send', severity: 'medium', title: '状態分離', status: 'pending' },
  { id: 68, group: 'message-send', severity: 'medium', title: '再送ID', status: 'pending' },
  { id: 69, group: 'message-send', severity: 'medium', title: 'Enter中断防止', status: 'pending' },
  { id: 70, group: 'message-send', severity: 'medium', title: '非同期競合防止', status: 'pending' },
  { id: 71, group: 'message-send', severity: 'medium', title: '送信時モデル検証', status: 'pending' },

  // Base64 / Binary transfer (5)
  { id: 72, group: 'binary-transfer', severity: 'high', title: 'ブラウザBase64廃止', status: 'pending' },
  { id: 73, group: 'binary-transfer', severity: 'high', title: 'SSE・履歴フィルター', status: 'pending' },
  { id: 74, group: 'binary-transfer', severity: 'high', title: 'バックプレッシャー', status: 'pending' },
  { id: 75, group: 'binary-transfer', severity: 'medium', title: '一括メモリ処理削減', status: 'pending' },
  { id: 76, group: 'binary-transfer', severity: 'medium', title: '画像デコード制限', status: 'pending' },
]);

const BASE64_IMAGE_DATA_URL_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]*/i;

/**
 * Evaluates whether all tracked OpenCode audit items have been resolved.
 *
 * @param {readonly Array<{id: number, severity: string, status: string}>} [items]
 */
export function evaluateOpenCodeAuditGate(items = OPENCODE_AUDIT_ITEMS) {
  let resolved = 0;
  let highPending = 0;
  let mediumPending = 0;
  const pendingIds = [];

  for (const item of items) {
    if (item.status === 'resolved') {
      resolved += 1;
      continue;
    }
    pendingIds.push(item.id);
    if (item.severity === 'high') {
      highPending += 1;
    } else if (item.severity === 'medium') {
      mediumPending += 1;
    }
  }

  return {
    ready: pendingIds.length === 0,
    total: items.length,
    resolved,
    pending: pendingIds.length,
    highPending,
    mediumPending,
    pendingIds,
  };
}

/**
 * Returns true if the given string or nested JSON-like value contains a
 * `data:image/...;base64,...` payload.
 *
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {boolean}
 */
export function containsBase64ImageData(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return BASE64_IMAGE_DATA_URL_RE.test(value);
  }
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const entry of value) {
      if (containsBase64ImageData(entry, seen)) return true;
    }
    return false;
  }

  for (const entry of Object.values(value)) {
    if (containsBase64ImageData(entry, seen)) return true;
  }
  return false;
}

/**
 * Rejects payloads containing Base64-encoded image data URLs.
 *
 * @param {unknown} payload
 * @param {string} [surface='payload']
 */
export function assertNoBrowserBase64(payload, surface = 'payload') {
  if (containsBase64ImageData(payload)) {
    const error = new Error(
      `Base64 image data is not allowed in ${surface} (OpenCode audit #72/#73).`,
    );
    error.code = 'OPENCODE_BASE64_IMAGE_FORBIDDEN';
    throw error;
  }
}
