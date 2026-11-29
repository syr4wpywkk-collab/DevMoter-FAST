import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function run(cmd, args, options) {
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 30000, ...options });
  return result;
}

function git(cwd, env, ...args) {
  const result = run("git", args, { cwd, env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function stub(bin, name, body) {
  await writeFile(join(bin, name), "#!/bin/sh\n" + body);
  await chmod(join(bin, name), 0o755);
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "devmoter-up-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const log = join(home, "calls.log");
  await mkdir(bin);
  await writeFile(join(home, "gitconfig"), "");
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    PATH: bin + ":" + process.env.PATH,
    CALL_LOG: log,
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1"
  };
  const authored = {
    ...env,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid"
  };
  await stub(bin, "npm", 'echo "npm $*" >> "$CALL_LOG"; mkdir -p node_modules\n');
  await stub(bin, "curl", 'printf 401\n');
  await stub(bin, "systemctl", [
    'echo "systemctl $*" >> "$CALL_LOG"',
    'case "$*" in',
    '  *WorkingDirectory*) echo "${UNIT_WORKDIR:-$PWD}" ;;',
    '  *" show "*) echo "POCKET_HOST=127.0.0.1 POCKET_PORT=8788" ;;',
    '  *is-failed*) exit 1 ;;',
    'esac',
    ""
  ].join("\n"));

  const origin = join(home, "origin.git");
  const seed = join(home, "seed");
  const repo = join(home, "repo");
  git(home, authored, "init", "-q", "--bare", "-b", "main", origin);
  git(home, authored, "init", "-q", "-b", "main", seed);
  await mkdir(join(seed, "scripts"));
  await writeFile(join(seed, "package.json"), JSON.stringify({ name: "devmoter-fast" }));
  await writeFile(join(seed, "package-lock.json"), "{}\n");
  await writeFile(join(seed, ".gitignore"), "node_modules\ndist\n");
  await writeFile(join(seed, "notes.txt"), "v1\n");
  await copyFile(join(root, "scripts/devmoter-up.sh"), join(seed, "scripts/devmoter-up.sh"));
  await writeFile(join(seed, "scripts/build-if-needed.sh"),
    'echo "build" >> "$CALL_LOG"; mkdir -p dist; touch dist/.devmoter-source-fingerprint\n');
  git(seed, authored, "add", "-A");
  git(seed, authored, "commit", "-qm", "v1");
  git(seed, authored, "remote", "add", "origin", origin);
  git(seed, authored, "push", "-q", "origin", "main");
  git(home, authored, "clone", "-q", origin, repo);
  return { home, env, authored, log, seed, repo };
}

function up(f) {
  return run("bash", [join(f.repo, "scripts/devmoter-up.sh")], {
    cwd: f.home, env: { ...f.env, DEVMOTER_UP_WAIT_SECONDS: "3" }
  });
}

test("devmoter backs up uncommitted work, moves to the latest main, rebuilds and restarts", async t => {
  const f = await fixture(t);
  await writeFile(join(f.seed, "notes.txt"), "v2\n");
  git(f.seed, f.authored, "commit", "-qam", "v2");
  git(f.seed, f.authored, "push", "-q", "origin", "main");
  const latest = git(f.seed, f.env, "rev-parse", "HEAD");

  git(f.repo, f.env, "switch", "-q", "-c", "feature");
  await writeFile(join(f.repo, "notes.txt"), "local edit\n");
  await writeFile(join(f.repo, "draft.txt"), "untracked\n");

  const result = up(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /http:\/\/127\.0\.0\.1:8788\//);

  assert.equal(git(f.repo, f.env, "rev-parse", "HEAD"), latest);
  assert.equal(git(f.repo, f.env, "symbolic-ref", "--short", "HEAD"), "main");
  assert.equal(git(f.repo, f.env, "status", "--porcelain"), "");
  const backup = git(f.repo, f.env, "for-each-ref", "--format=%(refname:short)", "refs/heads/devmoter-backup/");
  assert.match(backup, /^devmoter-backup\/\d{8}-\d{6}$/);
  assert.equal(git(f.repo, f.env, "show", backup + ":notes.txt"), "local edit");
  assert.equal(git(f.repo, f.env, "show", backup + ":draft.txt"), "untracked");

  const calls = await readFile(f.log, "utf8");
  assert.match(calls, /^npm ci$/m);
  assert.match(calls, /^build$/m);
  assert.match(calls, /^systemctl --user restart --no-block devmoter-fast\.service$/m);
});

test("a clean, current checkout skips the backup and npm ci but still rebuilds and restarts", async t => {
  const f = await fixture(t);
  assert.equal(up(f).status, 0);
  await rm(f.log);
  const result = up(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(f.repo, f.env, "for-each-ref", "refs/heads/devmoter-backup/"), "");
  const calls = await readFile(f.log, "utf8");
  assert.doesNotMatch(calls, /^npm /m);
  assert.match(calls, /^build$/m);
  assert.match(calls, /restart --no-block devmoter-fast\.service/);
});

test("local main commits missing from origin are kept on a backup branch", async t => {
  const f = await fixture(t);
  await writeFile(join(f.repo, "notes.txt"), "main only\n");
  git(f.repo, f.authored, "commit", "-qam", "local main");
  const local = git(f.repo, f.env, "rev-parse", "HEAD");
  const result = up(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const kept = git(f.repo, f.env, "for-each-ref", "--format=%(objectname)", "refs/heads/devmoter-backup/");
  assert.equal(kept, local);
  assert.notEqual(git(f.repo, f.env, "rev-parse", "HEAD"), local);
});

test("staged content and ignored files the update would overwrite are kept in the backup", async t => {
  const f = await fixture(t);
  await writeFile(join(f.seed, "local.env"), "from main\n");
  git(f.seed, f.authored, "add", "-f", "local.env");
  git(f.seed, f.authored, "commit", "-qm", "track local.env");
  git(f.seed, f.authored, "push", "-q", "origin", "main");

  await writeFile(join(f.repo, ".gitignore"), "node_modules\ndist\nlocal.env\n");
  git(f.repo, f.authored, "commit", "-qam", "ignore local.env");
  await writeFile(join(f.repo, "local.env"), "my secret settings\n");
  await writeFile(join(f.repo, "notes.txt"), "staged\n");
  git(f.repo, f.env, "add", "notes.txt");
  await writeFile(join(f.repo, "notes.txt"), "edited after staging\n");

  const result = up(f);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const backup = git(f.repo, f.env, "for-each-ref", "--format=%(refname:short)",
    "refs/heads/devmoter-backup/").split("\n").find(name => !name.endsWith("-main"));
  assert.equal(git(f.repo, f.env, "show", backup + "~1:notes.txt"), "staged");
  assert.equal(git(f.repo, f.env, "show", backup + ":notes.txt"), "edited after staging");
  assert.equal(git(f.repo, f.env, "show", backup + ":local.env"), "my secret settings");
});

test("a copy started by start-pocket.sh is stopped before the service restarts", async t => {
  const f = await fixture(t);
  const stateDir = join(f.home, ".config/opencode-pocket");
  await mkdir(stateDir, { recursive: true });
  const manual = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "server.mjs"], { stdio: "ignore" });
  const unrelated = spawn("sleep", ["30"], { stdio: "ignore" });
  t.after(() => { manual.kill(); unrelated.kill(); });
  await writeFile(join(stateDir, "pocket.pid"), manual.pid + "\n");
  await writeFile(join(stateDir, "opencode.pid"), unrelated.pid + "\n");
  const exited = new Promise(resolve => manual.on("exit", resolve));
  const result = await new Promise(resolve => {
    const child = spawn("bash", [join(f.repo, "scripts/devmoter-up.sh")], {
      cwd: f.home, env: { ...f.env, DEVMOTER_UP_WAIT_SECONDS: "3" }
    });
    let out = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { out += d; });
    child.on("exit", status => resolve({ status, out }));
  });
  assert.equal(result.status, 0, result.out);
  await exited;
  assert.match(result.out, new RegExp("pid " + manual.pid));
  assert.equal(unrelated.exitCode, null);
  assert.equal(unrelated.signalCode, null);
});

test("a failed restart reports the journal command and exits non-zero", async t => {
  const f = await fixture(t);
  await stub(join(f.home, "bin"), "curl", "exit 7\n");
  const result = up(f);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /journalctl --user -u devmoter-fast\.service/);
});

test("install-command writes a managed wrapper and never replaces a foreign command", async t => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-command-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, PATH: join(home, ".local/bin") + ":" + process.env.PATH };
  const install = () => run("bash", [join(root, "scripts/install-command.sh"), "--user"], { env });

  const first = install();
  assert.equal(first.status, 0, first.stderr);
  const target = join(home, ".local/bin/devmoter");
  const wrapper = await readFile(target, "utf8");
  assert.match(wrapper, /Managed by DevMoter FAST/);
  assert.ok(wrapper.includes(`exec bash "$REPO/scripts/devmoter-up.sh"`));
  assert.ok(wrapper.includes(`exec node "$REPO/cli/devmoter.mjs" "$@"`));
  assert.match(install().stdout, /unchanged/);

  const help = run(target, ["--help"], { env });
  assert.match(wrapper, /runs only as the owner/);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /devmoter up/);

  await writeFile(target, "#!/bin/sh\necho mine\n");
  const refused = install();
  assert.notEqual(refused.status, 0);
  assert.equal(await readFile(target, "utf8"), "#!/bin/sh\necho mine\n");
});

test("a service set up for another checkout is not restarted", async t => {
  const f = await fixture(t);
  const result = run("bash", [join(f.repo, "scripts/devmoter-up.sh")], {
    cwd: f.home, env: { ...f.env, DEVMOTER_UP_WAIT_SECONDS: "3", UNIT_WORKDIR: f.seed }
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /再起動しませんでした/);
  assert.match(result.stderr, /mv ".*systemd\/user\/devmoter-fast\.service" ".*\.service\.\d{8}-\d{6}\.bak" && bash "\/.*\/scripts\/install-systemd-user\.sh"/);
  assert.match(result.stderr, new RegExp(f.seed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(await readFile(f.log, "utf8"), /restart/);
});
