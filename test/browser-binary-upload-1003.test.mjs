import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("OpenCode and Codex abolish browser FileReader/Base64 upload and preview state", async () => {
  const [opencode, codex, server] = await Promise.all([
    readFile(new URL("../src/opencode.ts", import.meta.url), "utf8"),
    readFile(new URL("../src/codex.ts", import.meta.url), "utf8"),
    readFile(new URL("../server.mjs", import.meta.url), "utf8")
  ]);

  for (const [name, source] of [["opencode.ts", opencode], ["codex.ts", codex]]) {
    assert.doesNotMatch(source, /\bFileReader\b/, `${name} must not use FileReader`);
    assert.doesNotMatch(source, /\breadAsDataURL\b/, `${name} must not call readAsDataURL`);
    assert.doesNotMatch(source, /\bfileToDataUrl\b/, `${name} must not define/call fileToDataUrl`);
    assert.doesNotMatch(source, /\bdataUrl\b/, `${name} must not retain dataUrl on attachments`);
    assert.match(source, /"x-upload-name":\s*encodeURIComponent\(/, `${name} must send x-upload-name header`);
    assert.match(source, /"x-upload-type":\s*mime/, `${name} must send x-upload-type header`);
    assert.match(source, /URL\.createObjectURL\(/, `${name} must create Object URLs for image previews`);
    assert.match(source, /URL\.revokeObjectURL\(/, `${name} must revoke Object URLs when releasing previews`);
  }

  // Codex keeps structured localImage input referencing uploadId only.
  assert.match(codex, /type:\s*"localImage",\s*uploadId:\s*attachment\.uploadId/);

  // Server accepts raw binary uploads on /api/codex/upload.
  assert.match(server, /contentType\.startsWith\("application\/json"\)/);
  assert.match(server, /req\.headers\["x-upload-name"\]/);
  assert.match(server, /req\.headers\["x-upload-type"\]/);
  assert.match(server, /readRaw\(req,\s*15 \* 1024 \* 1024\)/);
});
