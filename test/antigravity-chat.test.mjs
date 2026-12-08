import test from "node:test";
import assert from "node:assert/strict";
import { createAntigravityRunner } from "../server/antigravity-chat.mjs";

test("Antigravity uses fixed plan flags, registered cwd and redacted output", async () => {
  const runner = createAntigravityRunner({
    env: { PATH: "/usr/bin", GOOGLE_API_KEY: "secret-value", DATABASE_URL: "private" },
    run: async (bin, args, options) => {
      assert.equal(bin, "agy");
      assert.deepEqual(args, ["--mode=plan", "--print=--dangerously-skip-permissions; echo nope"]);
      assert.equal(options.cwd, "/project");
      assert.equal(options.shell, false);
      assert.equal(options.env.DATABASE_URL, undefined);
      return { stdout: "answer secret-value", stderr: "" };
    }
  });
  assert.equal((await runner({ cwd: "/project", prompt: "--dangerously-skip-permissions; echo nope" })).output, "answer [REDACTED]");
});

test("Antigravity rejects empty prompts, concurrent requests and pre-aborted signals", async () => {
  let finish;
  const runner = createAntigravityRunner({ run: () => new Promise(resolve => { finish = resolve; }) });
  await assert.rejects(runner({ cwd: "/project", prompt: "" }), { status: 400 });
  const pending = runner({ cwd: "/project", prompt: "plan" });
  await assert.rejects(runner({ cwd: "/project", prompt: "another" }), { status: 409 });
  finish({ stdout: "ok" });
  await pending;
  await assert.rejects(runner({ cwd: "/project", prompt: "plan", signal: AbortSignal.abort() }), { status: 400 });
});

test("Antigravity does not leak spawn errors and releases the lock", async () => {
  const runner = createAntigravityRunner({ run: async () => { throw Object.assign(new Error("secret"), { code: "ENOENT" }); } });
  for (let i = 0; i < 2; i++) await assert.rejects(runner({ cwd: "/project", prompt: "plan" }), error => error.status === 503 && !error.message.includes("secret"));
});
