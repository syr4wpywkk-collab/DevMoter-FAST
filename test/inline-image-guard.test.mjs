import test from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeInlineImages,
  enforcePayloadSizeLimit,
  DEFAULT_SSE_EVENT_MAX_BYTES
} from "../server/inline-image-guard.mjs";

const LARGE_BASE64 = "A".repeat(40_000);
const SMALL_BASE64 = "B".repeat(512);

test("preserves normal text, URLs, and small data images", () => {
  const input = {
    type: "message.updated",
    text: "Hello world! Check https://example.com/image.png for details.",
    small: `data:image/png;base64,${SMALL_BASE64}`,
    count: 42
  };
  const { value, replacedCount } = sanitizeInlineImages(input);
  assert.equal(replacedCount, 0);
  assert.deepEqual(value, input);
});

test("replaces large standalone data:image base64 URL with placeholder or attachmentId", () => {
  const input = {
    type: "message.part.updated",
    part: {
      url: `data:image/png;base64,${LARGE_BASE64}`
    }
  };

  const withoutRef = sanitizeInlineImages(input);
  assert.equal(withoutRef.replacedCount, 1);
  assert.match(withoutRef.value.part.url, /^\[inline image omitted: image\/png, \d+ bytes\]$/);
  assert.ok(!JSON.stringify(withoutRef.value).includes(LARGE_BASE64));

  const withRef = sanitizeInlineImages(input, {
    resolveAttachmentId: () => "att-123"
  });
  assert.equal(withRef.replacedCount, 1);
  assert.match(withRef.value.part.url, /^\[image attachment:att-123 \(image\/png, \d+ bytes\)\]$/);
  assert.ok(!JSON.stringify(withRef.value).includes(LARGE_BASE64));
});

test("replaces large inline data:image embedded in markdown without corrupting surrounding text", () => {
  const input = {
    text: `Before ![pic](data:image/jpeg;base64,${LARGE_BASE64}) After`
  };
  const { value, replacedCount } = sanitizeInlineImages(input);
  assert.equal(replacedCount, 1);
  assert.ok(value.text.startsWith("Before ![pic]([inline image omitted: image/jpeg, "));
  assert.ok(value.text.endsWith(") After"));
  assert.ok(!value.text.includes(LARGE_BASE64));
});

test("replaces structured image base64 objects in OpenCode/Codex payloads", () => {
  const input = {
    result: {
      thread: {
        turns: [
          {
            items: [
              {
                type: "image",
                mimeType: "image/webp",
                data: LARGE_BASE64
              },
              {
                type: "text",
                text: "Normal reply"
              }
            ]
          }
        ]
      }
    }
  };

  const { value, replacedCount } = sanitizeInlineImages(input, {
    resolveAttachmentId: () => "att-codex-1"
  });
  assert.equal(replacedCount, 1);
  const imgItem = value.result.thread.turns[0].items[0];
  assert.equal(imgItem.data, undefined);
  assert.equal(imgItem.dataOmitted, true);
  assert.equal(imgItem.attachmentId, "att-codex-1");
  assert.equal(value.result.thread.turns[0].items[1].text, "Normal reply");
  assert.ok(!JSON.stringify(value).includes(LARGE_BASE64));
});

test("enforcePayloadSizeLimit omits oversized serialized payloads", () => {
  const small = { ok: true, msg: "hi" };
  const smallRes = enforcePayloadSizeLimit(small, { maxBytes: DEFAULT_SSE_EVENT_MAX_BYTES, label: "test.sse" });
  assert.equal(smallRes.truncated, false);
  assert.equal(smallRes.serialized, JSON.stringify(small));

  const huge = { ok: true, data: "x".repeat(2048) };
  const hugeRes = enforcePayloadSizeLimit(huge, { maxBytes: 512, label: "test.sse" });
  assert.equal(hugeRes.truncated, true);
  const parsed = JSON.parse(hugeRes.serialized);
  assert.equal(parsed.type, "payload.omitted");
  assert.equal(parsed.reason, "size_limit_exceeded");
  assert.equal(parsed.label, "test.sse");
});

test("handles circular references safely", () => {
  const obj = { name: "root" };
  obj.self = obj;
  const { value, replacedCount } = sanitizeInlineImages(obj);
  assert.equal(replacedCount, 0);
  assert.equal(value.self, "[Circular]");
});
