import test from "node:test";
import assert from "node:assert/strict";

import {
  IMAGE_MAX_DECODED_BYTES,
  IMAGE_MAX_DIMENSION,
  IMAGE_MAX_PIXELS,
  assertImageDecodeLimits,
  inspectImageDimensions,
  verifyImageAttachment,
  verifyUploadAttachment
} from "../server/attachment-format.mjs";

function makePng(width, height) {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeGif(width, height) {
  const buf = Buffer.alloc(10);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeJpeg(width, height) {
  const buf = Buffer.alloc(13);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(9, 4); // length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3; // components
  buf[12] = 0;
  return buf;
}

function makeWebpVp8x(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

test("inspectImageDimensions parses PNG, GIF, JPEG, and WebP VP8X headers", () => {
  assert.deepEqual(inspectImageDimensions(makePng(640, 480), "image/png"), { width: 640, height: 480 });
  assert.deepEqual(inspectImageDimensions(makeGif(320, 240), "image/gif"), { width: 320, height: 240 });
  assert.deepEqual(inspectImageDimensions(makeJpeg(1920, 1080), "image/jpeg"), { width: 1920, height: 1080 });
  assert.deepEqual(inspectImageDimensions(makeWebpVp8x(1280, 720), "image/webp"), { width: 1280, height: 720 });
});

test("verifyImageAttachment and verifyUploadAttachment enforce dimension and decode limits", () => {
  const okPng = makePng(1024, 768);
  const verified = verifyImageAttachment({ buffer: okPng, declaredMime: "image/png", fileName: "ok.png" });
  assert.equal(verified.mime, "image/png");
  assert.deepEqual(verified.dimensions, {
    width: 1024,
    height: 768,
    pixels: 1024 * 768,
    decodedBytes: 1024 * 768 * 4
  });

  const tooWidePng = makePng(IMAGE_MAX_DIMENSION + 1, 10);
  assert.throws(
    () => verifyImageAttachment({ buffer: tooWidePng, declaredMime: "image/png", fileName: "wide.png" }),
    err => err.status === 413 && err.code === "IMAGE_RESOLUTION_LIMIT"
  );

  const tooManyPixelsGif = makeGif(4096, 4096);
  assert.doesNotThrow(() => verifyUploadAttachment({ buffer: tooManyPixelsGif, declaredMime: "image/gif", fileName: "max.gif" }));

  const overPixelsWebp = makeWebpVp8x(5000, 5000);
  assert.throws(
    () => verifyUploadAttachment({ buffer: overPixelsWebp, declaredMime: "image/webp", fileName: "bomb.webp" }),
    err => err.status === 413 && err.code === "IMAGE_RESOLUTION_LIMIT"
  );

  assert.throws(
    () => assertImageDecodeLimits(makeJpeg(1000, 1000), "image/jpeg", { maxPixels: 500_000 }),
    err => err.status === 413 && err.code === "IMAGE_RESOLUTION_LIMIT"
  );

  assert.throws(
    () => assertImageDecodeLimits(makeJpeg(1000, 1000), "image/jpeg", { maxDecodedBytes: 1024 * 1024 }),
    err => err.status === 413 && err.code === "IMAGE_RESOLUTION_LIMIT"
  );

  assert.throws(
    () => assertImageDecodeLimits(Buffer.from([0x89, 0x50, 0x4e, 0x47]), "image/png", { requireDimensions: true }),
    err => err.status === 400 && err.code === "INVALID_IMAGE_DIMENSIONS"
  );

  assert.equal(IMAGE_MAX_PIXELS, 16_777_216);
  assert.equal(IMAGE_MAX_DECODED_BYTES, 64 * 1024 * 1024);
});
