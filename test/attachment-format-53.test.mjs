import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  verifyImageAttachment,
  verifyUploadAttachment
} from "../server/attachment-format.mjs";
import { createMultiApiAttachmentStore } from "../server/multi-api-attachments.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const password = "attachment-format-test-password-1234";
const authorization = `Basic ${Buffer.from(`devmoter:${password}`).toString("base64")}`;

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const VALID_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x14, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii")
]);
const VALID_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
const ELF_BINARY = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
const ZIP_BINARY = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const WASM_BINARY = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const PE_BINARY = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);
const RIFF_WAVE = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from("WAVE", "ascii")
]);

function toDataUrl(mime, buffer) {
  return `data:${mime};base64,${buffer.toString("base64")}`;
}

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForReady(child, timeoutMs = 8000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DevMoter test server did not become ready: ${output}`)), timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes("DevMoter FAST:")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`DevMoter test server exited early with code ${code}: ${output}`));
    });
  });
}

test("verifyUploadAttachment accepts genuine allowed images, PDF, and UTF-8 text formats", () => {
  assert.equal(
    verifyUploadAttachment({ buffer: VALID_PNG, declaredMime: "image/png", dataUrlMime: "image/png", fileName: "shot.png" }).mime,
    "image/png"
  );
  assert.equal(
    verifyUploadAttachment({ buffer: VALID_JPEG, declaredMime: "image/jpeg", dataUrlMime: "image/jpeg", fileName: "photo.jpg" }).mime,
    "image/jpeg"
  );
  assert.equal(
    verifyUploadAttachment({ buffer: VALID_GIF, declaredMime: "image/gif", dataUrlMime: "image/gif", fileName: "anim.gif" }).mime,
    "image/gif"
  );
  assert.equal(
    verifyUploadAttachment({ buffer: VALID_WEBP, declaredMime: "image/webp", dataUrlMime: "image/webp", fileName: "pic.webp" }).mime,
    "image/webp"
  );
  assert.equal(
    verifyUploadAttachment({ buffer: VALID_PDF, declaredMime: "application/pdf", dataUrlMime: "application/pdf", fileName: "spec.pdf" }).mime,
    "application/pdf"
  );
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from("hello world\n", "utf8"),
      declaredMime: "text/plain",
      dataUrlMime: "text/plain",
      fileName: "notes.txt"
    }).mime,
    "text/plain"
  );
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from('{"ok":true}', "utf8"),
      declaredMime: "application/json",
      dataUrlMime: "application/json",
      fileName: "config.json"
    }).mime,
    "application/json"
  );
  // Generic browser fallback MIME for markdown/source text files
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from("# Title\n\nBody\n", "utf8"),
      declaredMime: "application/octet-stream",
      dataUrlMime: "application/octet-stream",
      fileName: "README.md"
    }).mime,
    "text/markdown"
  );
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from("export const x = 1;\n", "utf8"),
      declaredMime: "application/octet-stream",
      dataUrlMime: "application/octet-stream",
      fileName: "index.ts"
    }).mime,
    "text/typescript"
  );
  // Browser-reported source file MIME types (Chromium/Linux: .py, .sh, .ts as video/mp2t)
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from("print('ok')\n", "utf8"),
      declaredMime: "text/x-python",
      dataUrlMime: "text/x-python",
      fileName: "script.py"
    }).mime,
    "text/x-python"
  );
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from("#!/usr/bin/env bash\necho ok\n", "utf8"),
      declaredMime: "application/x-sh",
      dataUrlMime: "application/x-sh",
      fileName: "run.sh"
    }).mime,
    "application/x-sh"
  );
  assert.equal(
    verifyUploadAttachment({
      buffer: Buffer.from("export type ID = string;\n", "utf8"),
      declaredMime: "video/mp2t",
      dataUrlMime: "video/mp2t",
      fileName: "types.ts"
    }).mime,
    "text/typescript"
  );
});

test("verifyUploadAttachment rejects MIME spoofing, extension spoofing, active markup, and disallowed binaries", () => {
  const cases = [
    // Spoofed image MIME with mismatched binary / text / active markup
    { buffer: VALID_JPEG, declaredMime: "image/png", dataUrlMime: "image/png", fileName: "spoof.png" },
    { buffer: Buffer.from("not a png", "utf8"), declaredMime: "image/png", dataUrlMime: "image/png", fileName: "fake.png" },
    { buffer: Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>", "utf8"), declaredMime: "image/png", dataUrlMime: "image/png", fileName: "xss.png" },
    { buffer: Buffer.from("<!DOCTYPE html><html><script>alert(1)</script></html>", "utf8"), declaredMime: "image/jpeg", dataUrlMime: "image/jpeg", fileName: "xss.jpg" },
    { buffer: RIFF_WAVE, declaredMime: "image/webp", dataUrlMime: "image/webp", fileName: "fake.webp" },
    // Spoofed PDF / JSON
    { buffer: Buffer.from("plain text", "utf8"), declaredMime: "application/pdf", dataUrlMime: "application/pdf", fileName: "fake.pdf" },
    { buffer: Buffer.from("{not-json", "utf8"), declaredMime: "application/json", dataUrlMime: "application/json", fileName: "broken.json" },
    // Disallowed declared MIME
    { buffer: Buffer.from("<svg/>", "utf8"), declaredMime: "image/svg+xml", dataUrlMime: "image/svg+xml", fileName: "icon.svg" },
    { buffer: Buffer.from("<html></html>", "utf8"), declaredMime: "text/html", dataUrlMime: "text/html", fileName: "page.html" },
    // Active markup disguised as text/plain
    { buffer: Buffer.from("  <svg onload=alert(1)></svg>", "utf8"), declaredMime: "text/plain", dataUrlMime: "text/plain", fileName: "notes.txt" },
    { buffer: Buffer.from("<!doctype html><body>hi</body>", "utf8"), declaredMime: "text/plain", dataUrlMime: "text/plain", fileName: "notes.txt" },
    // Disallowed binaries (ELF, ZIP, WASM, PE/MZ, invalid UTF-8 / NUL bytes)
    { buffer: ELF_BINARY, declaredMime: "application/octet-stream", dataUrlMime: "application/octet-stream", fileName: "payload" },
    { buffer: ELF_BINARY, declaredMime: "image/png", dataUrlMime: "image/png", fileName: "payload.png" },
    { buffer: ELF_BINARY, declaredMime: "text/x-python", dataUrlMime: "text/x-python", fileName: "spoof.py" },
    { buffer: Buffer.from([0x47, 0x40, 0x00, 0x10, 0x00]), declaredMime: "video/mp2t", dataUrlMime: "video/mp2t", fileName: "clip.ts" },
    { buffer: ZIP_BINARY, declaredMime: "application/octet-stream", dataUrlMime: "application/octet-stream", fileName: "archive.bin" },
    { buffer: WASM_BINARY, declaredMime: "application/octet-stream", dataUrlMime: "application/octet-stream", fileName: "mod.wasm" },
    { buffer: PE_BINARY, declaredMime: "application/octet-stream", dataUrlMime: "application/octet-stream", fileName: "run.exe" },
    { buffer: Buffer.from([0x61, 0x00, 0x62]), declaredMime: "text/plain", dataUrlMime: "text/plain", fileName: "nul.txt" },
    { buffer: Buffer.from([0xff, 0xfe, 0xfd]), declaredMime: "text/plain", dataUrlMime: "text/plain", fileName: "badutf8.txt" },
    // Declared MIME vs data URL MIME mismatch
    { buffer: VALID_PNG, declaredMime: "image/png", dataUrlMime: "image/jpeg", fileName: "mismatch.png" },
    // Extension spoofing
    { buffer: Buffer.from("hello", "utf8"), declaredMime: "application/octet-stream", dataUrlMime: "application/octet-stream", fileName: "fake.png" },
    { buffer: VALID_PNG, declaredMime: "image/png", dataUrlMime: "image/png", fileName: "fake.svg" },
    { buffer: VALID_PNG, declaredMime: "image/png", dataUrlMime: "image/png", fileName: "fake.jpg" },
    { buffer: VALID_PNG, declaredMime: "image/png", dataUrlMime: "image/png", fileName: "fake.txt" }
  ];

  for (const input of cases) {
    assert.throws(
      () => verifyUploadAttachment(input),
      error => error instanceof Error && error.status === 415,
      `Expected 415 rejection for ${input.fileName} (${input.declaredMime})`
    );
  }

  assert.throws(
    () => verifyUploadAttachment({ buffer: Buffer.alloc(0), declaredMime: "text/plain", fileName: "empty.txt" }),
    error => error instanceof Error && error.status === 400
  );
});

test("verifyImageAttachment and multiApiAttachmentStore reject spoofed images without writing files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-img-verify-"));
  try {
    const store = createMultiApiAttachmentStore({ directory: dir });

    await assert.rejects(
      store.save({ name: "spoof.png", mime: "image/png", buffer: Buffer.from("<svg onload=alert(1)/>", "utf8") }),
      error => error instanceof Error && error.status === 415
    );
    await assert.rejects(
      store.save({ name: "spoof.png", mime: "image/png", buffer: VALID_JPEG }),
      error => error instanceof Error && error.status === 415
    );
    await assert.rejects(
      store.save({ name: "evil.svg", mime: "image/svg+xml", buffer: Buffer.from("<svg/>", "utf8") }),
      error => error instanceof Error && error.status === 415
    );
    assert.deepEqual(await readdir(dir), []);

    const saved = await store.save({ name: "ok.png", mime: "image/png", buffer: VALID_PNG });
    assert.equal(saved.mime, "image/png");
    assert.equal(verifyImageAttachment({ buffer: VALID_WEBP, declaredMime: "image/webp", fileName: "ok.webp" }).mime, "image/webp");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HTTP upload endpoints accept genuine formats and reject spoofed formats with 415 without persisting files", async () => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-upload-http-"));
  const uploadDir = join(home, "uploads");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      POCKET_UPLOAD_DIR: uploadDir,
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: password
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForReady(child);

    const bootstrap = await fetch(`${origin}/api/devices/bootstrap`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-device-bootstrap"
      },
      body: JSON.stringify({ label: "attachment format test" })
    });
    assert.equal(bootstrap.status, 201);
    const deviceCookie = String(bootstrap.headers.get("set-cookie") || "").split(";", 1)[0];
    assert.match(deviceCookie, /^devmoter_device=/);

    // 1. Spoofed PNG (SVG payload) -> rejected 415 before writing to disk
    const spoofedSvg = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-spoof-svg"
      },
      body: JSON.stringify({
        name: "spoof.png",
        type: "image/png",
        data: toDataUrl("image/png", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>", "utf8"))
      })
    });
    assert.equal(spoofedSvg.status, 415);

    // 2. Disallowed ELF binary -> rejected 415
    const elfRes = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-elf"
      },
      body: JSON.stringify({
        name: "runner",
        type: "application/octet-stream",
        data: toDataUrl("application/octet-stream", ELF_BINARY)
      })
    });
    assert.equal(elfRes.status, 415);

    // 3. MIME mismatch (declared PNG, actual JPEG) -> rejected 415
    const mismatchRes = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-mismatch"
      },
      body: JSON.stringify({
        name: "photo.png",
        type: "image/png",
        data: toDataUrl("image/png", VALID_JPEG)
      })
    });
    assert.equal(mismatchRes.status, 415);

    // Confirm nothing was written to uploadDir for rejected requests
    await assert.rejects(() => readdir(uploadDir), { code: "ENOENT" });

    // 4. Genuine PNG -> accepted 200
    const genuinePng = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-valid-png"
      },
      body: JSON.stringify({
        name: "screen.png",
        type: "image/png",
        data: toDataUrl("image/png", VALID_PNG)
      })
    });
    assert.equal(genuinePng.status, 200);
    const pngPayload = await genuinePng.json();
    assert.equal(pngPayload.ok, true);
    assert.equal(pngPayload.type, "image/png");
    assert.match(String(pngPayload.uploadId || ""), /^[0-9a-f-]{36}$/i);

    // 5. Genuine PDF -> accepted 200
    const genuinePdf = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-valid-pdf"
      },
      body: JSON.stringify({
        name: "doc.pdf",
        type: "application/pdf",
        data: toDataUrl("application/pdf", VALID_PDF)
      })
    });
    assert.equal(genuinePdf.status, 200);
    assert.equal((await genuinePdf.json()).type, "application/pdf");

    // 6. Genuine UTF-8 text -> accepted 200
    const genuineText = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "upload-valid-txt"
      },
      body: JSON.stringify({
        name: "note.txt",
        type: "text/plain",
        data: toDataUrl("text/plain", Buffer.from("hello from opencode", "utf8"))
      })
    });
    assert.equal(genuineText.status, 200);
    assert.equal((await genuineText.json()).type, "text/plain");

    // 7. /api/llm/attachments rejects spoofed image with 415 and accepts genuine PNG with 200
    const llmSpoof = await fetch(`${origin}/api/llm/attachments`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "image/png",
        "x-devmoter-file-name": encodeURIComponent("spoof.png"),
        "x-pocket-operation-id": "llm-spoof-png"
      },
      body: Buffer.from("<html><script>alert(1)</script></html>", "utf8")
    });
    assert.equal(llmSpoof.status, 415);

    const llmValid = await fetch(`${origin}/api/llm/attachments`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "content-type": "image/png",
        "x-devmoter-file-name": encodeURIComponent("ok.png"),
        "x-pocket-operation-id": "llm-valid-png"
      },
      body: VALID_PNG
    });
    assert.equal(llmValid.status, 200);
    const llmPayload = await llmValid.json();
    assert.equal(llmPayload.attachment?.mime, "image/png");
  } finally {
    child.kill("SIGTERM");
    await once(child, "exit").catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});

test("OpenCode and Codex batch attachment upload always re-renders succeeded attachments in finally", async () => {
  const [opencodeSource, codexSource] = await Promise.all([
    readFile(join(repoRoot, "src/opencode.ts"), "utf8"),
    readFile(join(repoRoot, "src/codex.ts"), "utf8")
  ]);
  assert.match(
    opencodeSource,
    /async function addAttachments[\s\S]*?runAttachmentBatch\([\s\S]*?onUpdate:[\s\S]*?renderAttachments\(\);/
  );
  assert.match(
    codexSource,
    /async function addFiles[\s\S]*?runAttachmentBatch\([\s\S]*?onUpdate:[\s\S]*?renderAttachments\(\);/
  );
});
