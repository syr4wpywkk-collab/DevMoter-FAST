import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBuildId } from "../scripts/build-id.mjs";

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const gitAvailable = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

// resolveBuildId reads the repository in the process working directory, so each
// test builds a throwaway one and restores the real cwd afterwards.
async function inRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-build-id-"));
  git(dir, ["init", "-q"]);
  await writeFile(join(dir, "tracked.txt"), "one\n");
  git(dir, ["add", "tracked.txt"]);
  git(dir, ["-c", "user.email=build-id@devmoter.test", "-c", "user.name=DevMoter", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "initial"]);

  const previous = process.cwd();
  process.chdir(dir);
  t.after(async () => {
    process.chdir(previous);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("a clean tree reports the commit sha", { skip: !gitAvailable }, async t => {
  const dir = await inRepo(t);
  assert.equal(resolveBuildId({}), git(dir, ["rev-parse", "HEAD"]));
});

test("a dirty tree gets a build id that follows its content", { skip: !gitAvailable }, async t => {
  const dir = await inRepo(t);
  await writeFile(join(dir, "tracked.txt"), "two\n");
  const first = resolveBuildId({});
  await writeFile(join(dir, "tracked.txt"), "three\n");
  const second = resolveBuildId({});

  assert.match(first, /^[0-9a-f]{12}-dirty-[0-9a-f]{12}$/);
  assert.notEqual(first, second, "two dirty builds with different content must not share a build id");
  assert.equal(resolveBuildId({}), second, "unchanged content keeps its build id");
});

test("an untracked file's content changes the build id", { skip: !gitAvailable }, async t => {
  const dir = await inRepo(t);
  const path = join(dir, "notes.txt");
  await writeFile(path, "a\n");
  const first = resolveBuildId({});
  await writeFile(path, "b\n");
  assert.notEqual(first, resolveBuildId({}));
});

test("an explicit build id still wins", { skip: !gitAvailable }, async t => {
  await inRepo(t);
  assert.equal(resolveBuildId({ DEVMOTER_BUILD: "v1.2.3" }), "v1.2.3");
  assert.equal(resolveBuildId({ GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567" }), "0123456789abcdef0123456789abcdef01234567");
});
