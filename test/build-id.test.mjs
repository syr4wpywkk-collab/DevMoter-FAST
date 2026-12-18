import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBuildId } from "../scripts/build-id.mjs";
import { stampServiceWorkerCache } from "../scripts/service-worker-cache.mjs";

const workerSource = await readFile(new URL("../public/sw.js", import.meta.url), "utf8");
const cacheName = source => source.match(/^const CACHE = "([^"]+)";$/m)?.[1];

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function repository(t) {
  const root = await mkdtemp(join(tmpdir(), "devmoter-build-id-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, ["init", "-q"]);
  await mkdir(join(root, "module"), { recursive: true });
  await writeFile(join(root, "module", "app.js"), "export const value = 0;\n");
  await writeFile(join(root, "README.md"), "fixture\n");
  git(root, ["add", "."]);
  git(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture"]);
  return { root, module: join(root, "module"), sha: git(root, ["rev-parse", "HEAD"]) };
}

function id(cwd) {
  return resolveBuildId({}, { cwd });
}

test("a clean worktree uses the full HEAD commit as its stable build id", async t => {
  const { root, module, sha } = await repository(t);
  assert.equal(id(root), sha);
  assert.equal(id(module), sha);
});

test("consecutive dirty tracked-file builds get distinct valid ids and cleaning restores the commit id", async t => {
  const { module, sha } = await repository(t);
  const file = join(module, "app.js");
  await writeFile(file, "export const value = 1;\n");
  const first = id(module);
  assert.match(first, new RegExp(`^${sha.slice(0, 12)}-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$`));

  await writeFile(file, "export const value = 2;\n");
  const second = id(module);
  assert.match(second, new RegExp(`^${sha.slice(0, 12)}-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$`));
  assert.notEqual(first, second);
  assert.notEqual(
    cacheName(stampServiceWorkerCache(workerSource, first)),
    cacheName(stampServiceWorkerCache(workerSource, second)),
    "the PWA cache generation must change with the dirty source state"
  );

  await writeFile(file, "export const value = 0;\n");
  assert.equal(id(module), sha);
});

test("untracked source contents participate in the dirty build generation", async t => {
  const { module, sha } = await repository(t);
  const file = join(module, "new source.js");
  await writeFile(file, "export const value = 1;\n");
  const first = id(module);
  await writeFile(file, "export const value = 2;\n");
  const second = id(module);
  assert.notEqual(first, second);
  await unlink(file);
  assert.equal(id(module), sha);
});

test("untracked symlinks hash their link text rather than the target contents", { skip: process.platform === "win32" }, async t => {
  const { root, module } = await repository(t);
  const link = join(module, "Project notes");
  await symlink("../README.md", link);
  const original = id(module);
  assert.match(original, /-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$/);

  await writeFile(join(root, "README.md"), "updated outside the module\n");
  if (original.includes("-dirty-run-")) assert.notEqual(id(module), original);
  else assert.equal(id(module), original);

  await unlink(link);
  await symlink("../NOTES.md", link);
  assert.notEqual(id(module), original);
});

test("pinned Linux reads give the same content id on repeated builds", {
  skip: !(process.platform === "linux" && ["x64", "arm64"].includes(process.arch) && fs.existsSync("/proc/self/fd"))
}, async t => {
  const { module } = await repository(t);
  await writeFile(join(module, "test source.txt"), "ordinary fixture");
  const first = id(module);
  assert.match(first, /-dirty-[0-9a-f]{16}$/);
  assert.equal(id(module), first);
});

test("an unavailable fingerprint gets fresh cache ids, not a fixed unreadable hash", async t => {
  const { module, sha } = await repository(t);
  await writeFile(join(module, "source.js"), "sample\n");
  const originalOpen = fs.openSync;
  const override = t.mock.method(fs, "openSync", function(path, ...args) {
    if (typeof path === "string" && path.startsWith("/proc/self/fd/")) {
      throw Object.assign(new Error("proc unavailable"), { code: "ENOENT" });
    }
    return originalOpen.call(fs, path, ...args);
  });
  syncBuiltinESMExports();
  try {
    const first = id(module);
    const second = id(module);
    assert.match(first, new RegExp(`^${sha.slice(0, 12)}-dirty-run-[0-9a-f]{32}$`));
    assert.notEqual(second, first);
    assert.notEqual(cacheName(stampServiceWorkerCache(workerSource, first)), cacheName(stampServiceWorkerCache(workerSource, second)));
    await unlink(join(module, "source.js"));
    assert.equal(id(module), sha);
  } finally {
    override.mock.restore();
    syncBuiltinESMExports();
  }
});

test("staged and binary contents participate in the dirty build generation", async t => {
  const { module, sha } = await repository(t);
  const file = join(module, "blob.bin");
  await writeFile(file, Buffer.from([0, 1, 2, 0, 255]));
  git(module, ["add", "blob.bin"]);
  const staged = id(module);
  assert.match(staged, new RegExp(`^${sha.slice(0, 12)}-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$`));

  await writeFile(file, Buffer.from([0, 1, 3, 0, 255]));
  const mixed = id(module);
  assert.notEqual(mixed, "");
  assert.notEqual(staged, mixed);
});

test("staged-only state is part of the dirty fingerprint even when the worktree matches HEAD", async t => {
  const { module, sha } = await repository(t);
  const file = join(module, "app.js");
  const clean = "export const value = 0;\n";
  await writeFile(file, "export const value = 1;\n");
  git(module, ["add", "app.js"]);
  await writeFile(file, clean);
  const first = id(module);
  assert.match(first, new RegExp(`^${sha.slice(0, 12)}-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$`));

  await writeFile(file, "export const value = 2;\n");
  git(module, ["add", "app.js"]);
  await writeFile(file, clean);
  const second = id(module);
  assert.match(second, new RegExp(`^${sha.slice(0, 12)}-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$`));
  assert.notEqual(first, second);
});

test("large dirty diffs do not overflow build-id resolution or freeze the cache generation", async t => {
  const { module } = await repository(t);
  const file = join(module, "app.js");
  await writeFile(file, `export const value = "${"a".repeat(2 * 1024 * 1024)}";\n`);
  const first = id(module);
  assert.notEqual(first, "");
  await writeFile(file, `export const value = "${"a".repeat(2 * 1024 * 1024)}b";\n`);
  const second = id(module);
  assert.notEqual(second, "");
  assert.notEqual(first, second);
});

test("deleted files and scoped monorepo paths are represented honestly", async t => {
  const { root, module, sha } = await repository(t);
  await unlink(join(module, "app.js"));
  assert.match(id(module), new RegExp(`^${sha.slice(0, 12)}-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$`));

  await writeFile(join(module, "app.js"), "export const value = 0;\n");
  assert.equal(id(module), sha);
  await writeFile(join(root, "README.md"), "outside the module\n");
  assert.equal(id(module), sha, "a module-scoped FAST build is not invalidated by an unrelated monorepo file");
  assert.match(id(root), /-dirty-(?:[0-9a-f]{16}|run-[0-9a-f]{32})$/, "a root-scoped build still observes that file");
});

test("explicit build environment overrides retain their existing precedence", async t => {
  const { module } = await repository(t);
  assert.equal(resolveBuildId({ DEVMOTER_BUILD: " release_2026.12 " }, { cwd: module }), "release_2026.12");
  assert.equal(resolveBuildId({ DEVMOTER_BUILD: "bad id with spaces", GITHUB_SHA: "a".repeat(40) }, { cwd: module }), "a".repeat(40));
});
