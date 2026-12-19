import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAuthorizedUploadPath } from "../server/security-helpers.mjs";

function makeRegistry(entries) {
  return {
    get(id) {
      if (!entries.has(id)) {
        const err = new Error("Upload not found");
        err.status = 400;
        throw err;
      }
      return entries.get(id);
    }
  };
}

test("resolveAuthorizedUploadPath enforces principal ownership and storage realpath boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "devmoter-upload-996-"));
  try {
    const uploadDir = await mkdtemp(join(root, "uploads-"));
    const outsideDir = await mkdtemp(join(root, "outside-"));

    const validFile = join(uploadDir, "img.png");
    await writeFile(validFile, "png-data");

    const outsideFile = join(outsideDir, "secret.txt");
    await writeFile(outsideFile, "secret");

    const escapeLink = join(uploadDir, "escape.png");
    await symlink(outsideFile, escapeLink);

    const uploadRegistry = makeRegistry(
      new Map([
        ["valid-id", { path: validFile, principal: "alice" }],
        ["escape-link-id", { path: escapeLink, principal: "alice" }],
        ["outside-id", { path: outsideFile, principal: "alice" }]
      ])
    );

    const resolved = await resolveAuthorizedUploadPath({
      id: "valid-id",
      uploadDir,
      uploadRegistry,
      principal: "alice"
    });
    assert.equal(resolved, await realpath(validFile));

    await assert.rejects(
      () =>
        resolveAuthorizedUploadPath({
          id: "valid-id",
          uploadDir,
          uploadRegistry,
          principal: "bob"
        }),
      error => error?.status === 403
    );

    await assert.rejects(
      () =>
        resolveAuthorizedUploadPath({
          id: "escape-link-id",
          uploadDir,
          uploadRegistry,
          principal: "alice"
        }),
      error => error?.status === 403
    );

    await assert.rejects(
      () =>
        resolveAuthorizedUploadPath({
          id: "outside-id",
          uploadDir,
          uploadRegistry,
          principal: "alice"
        }),
      error => error?.status === 403
    );

    await assert.rejects(
      () =>
        resolveAuthorizedUploadPath({
          id: "missing-id",
          uploadDir,
          uploadRegistry,
          principal: "alice"
        }),
      error => error?.status === 400
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
