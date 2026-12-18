import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const BUILD_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const DIRTY_HASH_LENGTH = 16;
const WORKTREE_FILE_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function gitBytes(args, cwd) {
  return execFileSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

function hashWorktreeFile(hash, cwd, path) {
  hash.update("file\0");
  hash.update(path);
  hash.update("\0");
  const fullPath = join(cwd, path);
  let stat;
  try {
    stat = lstatSync(fullPath, { bigint: true });
  } catch (error) {
    hash.update(`missing:${error.code || "unknown"}\0`);
    return;
  }
  try {
    if (!stat.isFile()) {
      hash.update(`${stat.mode}:${stat.size}\0`);
      if (stat.isSymbolicLink()) hash.update(readlinkSync(fullPath));
    } else {
      // Do not follow a replacement symlink or wait for a replacement pipe where supported.
      const fd = openSync(fullPath, WORKTREE_FILE_FLAGS);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
          hash.update("unreadable:changed\0");
        } else {
          // Hash the metadata and contents of the same opened regular file.
          hash.update(`${opened.mode}:${opened.size}\0`);
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let bytes = 0;
          while ((bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, bytes));
        }
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    hash.update(`unreadable:${error.code || "unknown"}\0`);
  }
  hash.update("\0");
}

function pathsOf(output) {
  return output.toString("utf8").split("\0").filter(Boolean);
}

function worktreeScope(cwd) {
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  const prefix = git(["rev-parse", "--show-prefix"], cwd);
  return { root, pathspec: prefix || "." };
}

function dirtyStateHash(cwd) {
  const { root, pathspec } = worktreeScope(cwd);
  const diffArgs = ["diff", "--no-ext-diff", "--no-renames", "--abbrev=40", "-z", "HEAD"];
  const hash = createHash("sha256");
  hash.update("raw-diff\0");
  hash.update(gitBytes([...diffArgs, "--raw", "--", pathspec], root));
  hash.update("staged-raw-diff\0");
  hash.update(gitBytes(["diff", "--cached", "--no-ext-diff", "--no-renames", "--abbrev=40", "-z", "HEAD", "--raw", "--", pathspec], root));
  const tracked = pathsOf(gitBytes([...diffArgs, "--name-only", "--", pathspec], root));
  const untracked = pathsOf(gitBytes(["ls-files", "-z", "--others", "--exclude-standard", "--", pathspec], root)).sort();
  const changed = [...new Set([...tracked, ...untracked])].sort();
  for (const path of changed) hashWorktreeFile(hash, root, path);
  return hash.digest("hex").slice(0, DIRTY_HASH_LENGTH);
}

// Identifier of the web bundle being built, shown in Settings > Diagnostics.
// Empty (shown as "unknown") when it cannot be determined.
export function resolveBuildId(env = process.env, options = {}) {
  for (const value of [env.DEVMOTER_BUILD, env.GITHUB_SHA]) {
    const text = (value || "").trim();
    if (BUILD_ID_PATTERN.test(text)) return text;
  }
  const cwd = options.cwd || process.cwd();
  try {
    const sha = git(["rev-parse", "HEAD"], cwd);
    if (!/^[0-9a-f]{40}$/.test(sha)) return "";
    const status = gitBytes(["status", "--porcelain=v1", "-z", "--", "."], cwd);
    return status.length ? `${sha.slice(0, 12)}-dirty-${dirtyStateHash(cwd)}` : sha;
  } catch {
    return "";
  }
}
