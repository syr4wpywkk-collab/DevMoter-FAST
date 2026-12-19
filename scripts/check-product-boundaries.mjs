import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// Git records paths using forward slashes, including gitlinks and symlinks.
// Fail even if an embedded implementation is reintroduced as a submodule.
export function findEmbeddedBasePaths(trackedPaths) {
  return trackedPaths.filter(path => path === "base" || path.startsWith("base/"));
}

export function checkProductBoundaries({ cwd = process.cwd(), exec = execFileSync } = {}) {
  const tracked = exec("git", ["ls-files", "-z"], {
    cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024
  }).split("\0").filter(Boolean);
  return findEmbeddedBasePaths(tracked);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const violations = checkProductBoundaries();
    if (violations.length) {
      console.error("Embedded Base source is not allowed in FAST (" + violations.length + " tracked paths).");
      for (const path of violations.slice(0, 20)) console.error(JSON.stringify(path));
      process.exitCode = 1;
    } else {
      console.log("FAST Base product boundary passed.");
    }
  } catch (error) {
    console.error("Unable to verify FAST product boundary:", error.message);
    process.exitCode = 1;
  }
}
