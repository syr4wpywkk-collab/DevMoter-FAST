import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const BUILD_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const DIRTY_HASH_LENGTH = 16;
// Linux UAPI O_PATH for x86-64 and AArch64; Node does not expose the constant.
const LINUX_PATH_FLAG = 0o10000000;
const CAN_PIN_WORKTREE = process.platform === "linux" && ["x64", "arm64"].includes(process.arch);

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
  let pin;
  try {
    // A metadata-only handle does not activate special files or follow the leaf.
    pin = openSync(fullPath, LINUX_PATH_FLAG | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    hash.update("missing:ENOENT\0");
    return;
  }
  try {
    const stat = fstatSync(pin, { bigint: true });
    if (stat.isFile()) {
      // The held descriptor cannot be rebound by renaming a worktree entry.
      const fd = openSync(`/proc/self/fd/${pin}`, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("changed file");
        hash.update(`${opened.mode}:${opened.size}\0`);
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let remaining = opened.size;
        while (remaining > 0n) {
          const count = readSync(fd, buffer, 0, Number(remaining < 65536n ? remaining : 65536n), null);
          if (!count) throw new Error("changed length");
          hash.update(buffer.subarray(0, count));
          remaining -= BigInt(count);
        }
        const after = fstatSync(fd, { bigint: true });
        if (after.size !== opened.size || after.ctimeNs !== opened.ctimeNs) throw new Error("changed file");
      } finally {
        closeSync(fd);
      }
    } else {
      hash.update(`${stat.mode}:${stat.size}\0`);
      if (stat.isSymbolicLink()) {
        // A link contributes its own text, not the target contents.
        const target = readlinkSync(fullPath);
        const current = lstatSync(fullPath, { bigint: true });
        if (current.dev !== stat.dev || current.ino !== stat.ino) throw new Error("changed link");
        hash.update(target);
      }
    }
  } finally {
    closeSync(pin);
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
    if (!status.length) return sha;
    if (CAN_PIN_WORKTREE) {
      try {
        return `${sha.slice(0, 12)}-dirty-${dirtyStateHash(cwd)}`;
      } catch {
        // Unavailable procfs or unverifiable snapshot: never reopen a mutable path.
      }
    }
    // A nonce buys cache freshness when a content fingerprint cannot be trusted.
    // Vite resolves this once per build for both diagnostics and the worker stamp.
    return `${sha.slice(0, 12)}-dirty-run-${randomBytes(16).toString("hex")}`;
  } catch {
    return "";
  }
}
