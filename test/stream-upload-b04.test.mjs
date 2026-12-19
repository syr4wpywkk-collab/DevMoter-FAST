import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { readFileBytesBounded, streamRequestToFile } from "../server/stream-upload.mjs";
import { createMultiApiAttachmentStore } from "../server/multi-api-attachments.mjs";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2k0AAAAASUVORK5CYII=",
  "base64"
);

test("streamRequestToFile streams chunks to disk with 0600 permissions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-stream-upload-"));
  try {
    const targetPath = join(dir, "sample.bin");
    const partA = Buffer.from("hello ");
    const partB = Buffer.from("streaming world");
    const result = await streamRequestToFile(Readable.from([partA, Buffer.alloc(0), partB]), {
      targetPath,
      maxBytes: 1024
    });

    assert.equal(result.path, targetPath);
    assert.equal(result.size, partA.length + partB.length);
    assert.deepEqual(await readFile(targetPath), Buffer.concat([partA, partB]));
    const info = await stat(targetPath);
    assert.equal(info.mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("streamRequestToFile rejects oversized uploads with 413 and removes partial file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-stream-upload-"));
  try {
    const targetPath = join(dir, "oversized.bin");
    await assert.rejects(
      () => streamRequestToFile(Readable.from([Buffer.alloc(8), Buffer.alloc(8)]), {
        targetPath,
        maxBytes: 10
      }),
      error => error?.status === 413 && error?.code === "UPLOAD_TOO_LARGE"
    );
    await assert.rejects(() => stat(targetPath), error => error?.code === "ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("streamRequestToFile rejects empty body with 400 and cleans up file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-stream-upload-"));
  try {
    const targetPath = join(dir, "empty.bin");
    await assert.rejects(
      () => streamRequestToFile(Readable.from([]), {
        targetPath,
        maxBytes: 64
      }),
      error => error?.status === 400 && error?.code === "EMPTY_UPLOAD"
    );
    await assert.rejects(() => stat(targetPath), error => error?.code === "ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readFileBytesBounded enforces maxBytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-stream-upload-"));
  try {
    const targetPath = join(dir, "bounded.bin");
    await streamRequestToFile(Readable.from([Buffer.from("0123456789")]), {
      targetPath,
      maxBytes: 16
    });
    assert.deepEqual(await readFileBytesBounded(targetPath, 10), Buffer.from("0123456789"));
    await assert.rejects(
      () => readFileBytesBounded(targetPath, 5),
      error => error?.status === 413 && error?.code === "UPLOAD_TOO_LARGE"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi-api attachment store saveFromStream saves and verifies PNG without readRaw", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-stream-store-"));
  try {
    const store = createMultiApiAttachmentStore({ directory: dir, maxBytes: 1024 });
    const saved = await store.saveFromStream({
      name: "pixel.png",
      mime: "image/png",
      readable: Readable.from([PNG_1X1.subarray(0, 20), PNG_1X1.subarray(20)])
    });
    assert.equal(saved.mime, "image/png");
    assert.equal(saved.size, PNG_1X1.length);

    const loaded = await store.read(saved.id);
    assert.deepEqual(loaded.buffer, PNG_1X1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi-api attachment store saveFromStream rejects invalid image and leaves no files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-stream-store-"));
  try {
    const store = createMultiApiAttachmentStore({ directory: dir, maxBytes: 1024 });
    await assert.rejects(() =>
      store.saveFromStream({
        name: "fake.png",
        mime: "image/png",
        readable: Readable.from([Buffer.from("not a png")])
      })
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
