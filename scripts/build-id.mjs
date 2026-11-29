import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const BUILD_ID_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

// Fingerprint of the uncommitted work. Without it every build of a dirty tree
// shares `${sha}-dirty`, so two builds of two different working trees ship the
// same build id and the same service worker cache name: the browser keeps the
// old worker and the bundle it already cached.
function dirtyFingerprint(status) {
  const hash = createHash("sha256");
  for (const entry of status.split("\n").sort()) {
    hash.update(entry);
    hash.update("\0");
    const code = entry.slice(0, 2);
    const path = entry.slice(3).split(" -> ").pop();
    if (!path || code.includes("D")) {
      hash.update("deleted");
      continue;
    }
    try {
      hash.update(git(["hash-object", "--", path]));
    } catch {
      hash.update("unreadable");
    }
  }
  return hash.digest("hex").slice(0, 12);
}

// Identifier of the web bundle being built, shown in Settings > Diagnostics.
// Empty (shown as "unknown") when it cannot be determined.
export function resolveBuildId(env = process.env) {
  for (const value of [env.DEVMOTER_BUILD, env.GITHUB_SHA]) {
    const text = (value || "").trim();
    if (BUILD_ID_PATTERN.test(text)) return text;
  }
  try {
    const sha = git(["rev-parse", "HEAD"]);
    if (!/^[0-9a-f]{40}$/.test(sha)) return "";
    const status = git(["status", "--porcelain", "--untracked-files=all"]);
    if (!status) return sha;
    return `${sha.slice(0, 12)}-dirty-${dirtyFingerprint(status)}`;
  } catch {
    return "";
  }
}
