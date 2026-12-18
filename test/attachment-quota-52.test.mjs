import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAttachmentQuotaManager,
  createUploadConcurrencyLimiter,
  readAttachmentQuotaConfig,
  resolveAttachmentPrincipal
} from "../server/attachment-quota.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const password = "attachment-quota-test-password-52";
const authorization = `Basic ${Buffer.from(`devmoter:${password}`).toString("base64")}`;

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=",
  "base64"
);

async function fileExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => (error ? reject(error) : resolve())));
  return port;
}

async function waitForReady(child, timeoutMs = 8000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`DevMoter attachment quota test server did not become ready: ${output}`)),
      timeoutMs
    );
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes("DevMoter FAST:")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", chunk => {
      output += chunk.toString();
    });
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`DevMoter attachment quota test server exited early with code ${code}: ${output}`));
    });
  });
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    once(child, "exit"),
    new Promise(resolve => setTimeout(resolve, 3000))
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

test("resolveAttachmentPrincipal distinguishes owner, session, sso, basic, and anonymous principals", () => {
  assert.equal(resolveAttachmentPrincipal({}, { ownerSession: { ownerId: "u1", id: "s1" } }), "owner:u1");
  assert.equal(resolveAttachmentPrincipal({}, { ownerSession: { id: "s1" } }), "session:s1");
  assert.equal(resolveAttachmentPrincipal({}, { ssoSession: { sub: "sub-9" } }), "sso:sub-9");
  assert.equal(resolveAttachmentPrincipal({}, { basicAuthenticated: true, basicUsername: "alice" }), "basic:alice");
  assert.equal(resolveAttachmentPrincipal({}), "anonymous");
});

test("createUploadConcurrencyLimiter enforces per-principal and global limits with idempotent release", () => {
  const limiter = createUploadConcurrencyLimiter({ maxConcurrent: 3, maxConcurrentPerPrincipal: 2 });

  const a1 = limiter.acquire("owner:a");
  const a2 = limiter.acquire("owner:a");
  const a3 = limiter.acquire("owner:a");
  assert.equal(a1.allowed, true);
  assert.equal(a2.allowed, true);
  assert.equal(a3.allowed, false);
  assert.equal(a3.status, 429);
  assert.equal(a3.code, "ATTACHMENT_UPLOAD_CONCURRENCY_LIMIT");
  assert.equal(a3.scope, "principal");

  const b1 = limiter.acquire("owner:b");
  assert.equal(b1.allowed, true);

  const b2 = limiter.acquire("owner:b");
  assert.equal(b2.allowed, false);
  assert.equal(b2.status, 429);
  assert.equal(b2.scope, "global");

  a1.release();
  a1.release();
  assert.equal(limiter.stats("owner:a").principalActive, 1);
  assert.equal(limiter.stats().active, 2);

  const b2Retry = limiter.acquire("owner:b");
  assert.equal(b2Retry.allowed, true);

  a2.release();
  b1.release();
  b2Retry.release();
  assert.equal(limiter.stats().active, 0);
});

test("createAttachmentQuotaManager enforces per-principal and global quotas and prevents TOCTOU overbooking", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-quota-unit-"));
  let clock = 1_000_000;
  try {
    const manager = createAttachmentQuotaManager({
      uploadDir: dir,
      ttlMs: 10_000,
      inUseGraceMs: 2_000,
      maxFileBytes: 1_000,
      maxPrincipalBytes: 1_500,
      maxPrincipalCount: 2,
      maxGlobalBytes: 2_500,
      maxGlobalCount: 3,
      now: () => clock
    });

    await assert.rejects(
      () => manager.reserve({ principal: "owner:a", bytes: 1_001 }),
      error => error.status === 413 && error.code === "ATTACHMENT_FILE_TOO_LARGE"
    );

    const r1 = await manager.reserve({ principal: "owner:a", bytes: 800 });
    const p1 = join(dir, "a1.bin");
    await writeFile(p1, Buffer.alloc(800, 1));
    manager.commit(r1, { path: p1, name: "a1.bin", size: 800 });

    // In-flight reservation counts toward quota immediately.
    const r2 = await manager.reserve({ principal: "owner:a", bytes: 600 });
    await assert.rejects(
      () => manager.reserve({ principal: "owner:a", bytes: 100 }),
      error => error.status === 429 && error.code === "ATTACHMENT_PRINCIPAL_COUNT_LIMIT"
    );
    manager.abort(r2);

    // After aborting r2, storage quota for principal a (800 + 800 > 1500) is still enforced.
    await assert.rejects(
      () => manager.reserve({ principal: "owner:a", bytes: 800 }),
      error => error.status === 413 && error.code === "ATTACHMENT_PRINCIPAL_QUOTA_EXCEEDED"
    );

    // Principal b has an independent quota, up to global limits.
    const rb1 = await manager.reserve({ principal: "owner:b", bytes: 900 });
    const pb1 = join(dir, "b1.bin");
    await writeFile(pb1, Buffer.alloc(900, 2));
    manager.commit(rb1, { path: pb1, name: "b1.bin", size: 900 });

    // Global storage limit (800 + 900 + 900 = 2600 > 2500).
    await assert.rejects(
      () => manager.reserve({ principal: "owner:c", bytes: 900 }),
      error => error.status === 413 && error.code === "ATTACHMENT_GLOBAL_QUOTA_EXCEEDED"
    );

    // Global count limit (3 entries max).
    const rc1 = await manager.reserve({ principal: "owner:c", bytes: 500 });
    const pc1 = join(dir, "c1.bin");
    await writeFile(pc1, Buffer.alloc(500, 3));
    manager.commit(rc1, { path: pc1, name: "c1.bin", size: 500 });

    await assert.rejects(
      () => manager.reserve({ principal: "owner:d", bytes: 100 }),
      error => error.status === 429 && error.code === "ATTACHMENT_GLOBAL_COUNT_LIMIT"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createAttachmentQuotaManager deletes expired and orphan files on disk while protecting in-use files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-quota-ttl-"));
  const outsideDir = await mkdtemp(join(tmpdir(), "devmoter-quota-outside-"));
  let clock = 10_000_000;
  try {
    const manager = createAttachmentQuotaManager({
      uploadDir: dir,
      ttlMs: 5_000,
      inUseGraceMs: 2_000,
      orphanGraceMs: 5_000,
      maxFileBytes: 10_000,
      maxPrincipalBytes: 10_000,
      maxPrincipalCount: 10,
      maxGlobalBytes: 10_000,
      maxGlobalCount: 10,
      now: () => clock
    });

    const r1 = await manager.reserve({ principal: "owner:a", bytes: 100 });
    const expiredPath = join(dir, "expired.txt");
    await writeFile(expiredPath, Buffer.alloc(100, 65));
    const expiredId = manager.commit(r1, { path: expiredPath, name: "expired.txt", size: 100 });

    const r2 = await manager.reserve({ principal: "owner:a", bytes: 100 });
    const inUsePath = join(dir, "in-use.txt");
    await writeFile(inUsePath, Buffer.alloc(100, 66));
    const inUseId = manager.commit(r2, { path: inUsePath, name: "in-use.txt", size: 100 });

    // Create an old managed orphan file, a fresh managed orphan file, and an unrelated user file in uploadDir.
    const oldOrphan = join(dir, "1700000000000-11111111-1111-4111-8111-111111111111-orphan-old.txt");
    await writeFile(oldOrphan, "stale");
    const staleDate = new Date(clock - 20_000);
    await utimes(oldOrphan, staleDate, staleDate);

    const unrelatedFile = join(dir, "unrelated-user-notes.txt");
    await writeFile(unrelatedFile, "keep-me");
    await utimes(unrelatedFile, staleDate, staleDate);

    const freshOrphan = join(dir, "1700000000001-22222222-2222-4222-8222-222222222222-orphan-fresh.txt");
    await writeFile(freshOrphan, "fresh");
    const freshDate = new Date(clock + 6_000);
    await utimes(freshOrphan, freshDate, freshDate);

    // Path outside uploadDir must never be deleted even if registered.
    const outsidePath = join(outsideDir, "protected.txt");
    await writeFile(outsidePath, "do-not-delete");
    const rOut = await manager.reserve({ principal: "owner:a", bytes: 13 });
    manager.commit(rOut, { path: outsidePath, name: "protected.txt", size: 13 });

    // Hold inUseId while TTL expires and sweep runs.
    await manager.withInUse([inUseId], async () => {
      clock += 10_000;
      const result = await manager.sweep({ includeOrphans: true });
      assert.equal(result.removedEntries, 2);
      assert.equal(result.removedOrphans, 1);

      assert.equal(await fileExists(expiredPath), false);
      assert.equal(await fileExists(oldOrphan), false);
      assert.equal(await fileExists(unrelatedFile), true);
      assert.equal(await fileExists(freshOrphan), true);
      assert.equal(await fileExists(outsidePath), true);
      assert.equal(await fileExists(inUsePath), true);
      assert.throws(() => manager.get(expiredId), /unavailable|expired/i);
      assert.equal(manager.get(inUseId).path, inUsePath);
    });

    // Right after release, inUseId is still protected for inUseGraceMs (2_000ms).
    clock += 1_000;
    await manager.sweep();
    assert.equal(await fileExists(inUsePath), true);

    // After inUseGraceMs elapses, inUseId is swept and deleted from disk.
    clock += 2_000;
    const afterRelease = await manager.sweep();
    assert.equal(afterRelease.removedEntries, 1);
    assert.equal(await fileExists(inUsePath), false);
    assert.equal(manager.stats().globalCount, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});

test("holdSessionLeases protects async turn attachments past TTL until released", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-session-lease-"));
  try {
    let clock = 1_700_000_000_000;
    const manager = createAttachmentQuotaManager({
      uploadDir: dir,
      ttlMs: 5_000,
      inUseGraceMs: 1_000,
      now: () => clock
    });

    const r = await manager.reserve({ principal: "owner:a", bytes: 64 });
    const filePath = join(dir, "async-turn.txt");
    await writeFile(filePath, Buffer.alloc(64, 65));
    const id = manager.commit(r, { path: filePath, name: "async-turn.txt", size: 64 });

    manager.holdSessionLeases("codex:thread-1", [id], { maxHoldMs: 60_000 });

    // Advance well past TTL while turn is still running.
    clock += 30_000;
    const duringTurn = await manager.sweep();
    assert.equal(duringTurn.removedEntries, 0);
    assert.equal(await fileExists(filePath), true);
    assert.equal(manager.get(id).path, filePath);

    // Release session leases on turn/completed, then expire after inUseGraceMs.
    assert.equal(manager.releaseSessionLeases("codex:thread-1"), 1);
    clock += 500;
    await manager.sweep();
    assert.equal(await fileExists(filePath), true);

    clock += 1_000;
    const afterTurn = await manager.sweep();
    assert.equal(afterTurn.removedEntries, 1);
    assert.equal(await fileExists(filePath), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("validateTurnAttachments enforces per-turn attachment count and total bytes limits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "devmoter-turn-limit-"));
  try {
    const manager = createAttachmentQuotaManager({
      uploadDir: dir,
      maxAttachmentsPerTurn: 2,
      maxAttachmentBytesPerTurn: 1_000
    });

    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await manager.reserve({ principal: "owner:a", bytes: 600 });
      const p = join(dir, `f${i}.txt`);
      await writeFile(p, Buffer.alloc(600, 97 + i));
      ids.push(manager.commit(r, { path: p, name: `f${i}.txt`, size: 600 }));
    }

    assert.equal(manager.validateTurnAttachments([ids[0]]).length, 1);

    assert.throws(
      () => manager.validateTurnAttachments([ids[0], ids[1]]),
      error => error.status === 413 && error.code === "ATTACHMENT_TURN_BYTES_LIMIT"
    );

    assert.throws(
      () => manager.validateTurnAttachments([ids[0], ids[1], ids[2]]),
      error => error.status === 413 && error.code === "ATTACHMENT_TURN_COUNT_LIMIT"
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readAttachmentQuotaConfig parses env overrides and falls back safely on invalid values", () => {
  const cfg = readAttachmentQuotaConfig({
    DEVMOTER_UPLOAD_TTL_MS: "120000",
    DEVMOTER_UPLOAD_MAX_PRINCIPAL_BYTES: "4096",
    DEVMOTER_UPLOAD_MAX_GLOBAL_BYTES: "8192",
    DEVMOTER_UPLOAD_MAX_PRINCIPAL_COUNT: "5",
    DEVMOTER_UPLOAD_MAX_GLOBAL_COUNT: "10",
    DEVMOTER_UPLOAD_MAX_CONCURRENT: "3",
    DEVMOTER_UPLOAD_MAX_CONCURRENT_PER_PRINCIPAL: "2",
    DEVMOTER_CODEX_MAX_ATTACHMENTS_PER_TURN: "4",
    DEVMOTER_CODEX_MAX_ATTACHMENT_BYTES_PER_TURN: "2048"
  });
  assert.equal(cfg.ttlMs, 120000);
  assert.equal(cfg.maxPrincipalBytes, 4096);
  assert.equal(cfg.maxGlobalBytes, 8192);
  assert.equal(cfg.maxPrincipalCount, 5);
  assert.equal(cfg.maxGlobalCount, 10);
  assert.equal(cfg.maxConcurrent, 3);
  assert.equal(cfg.maxConcurrentPerPrincipal, 2);
  assert.equal(cfg.maxAttachmentsPerTurn, 4);
  assert.equal(cfg.maxAttachmentBytesPerTurn, 2048);

  const fallback = readAttachmentQuotaConfig({
    DEVMOTER_UPLOAD_TTL_MS: "not-a-number",
    DEVMOTER_UPLOAD_MAX_PRINCIPAL_COUNT: "-5"
  });
  assert.equal(fallback.ttlMs, 60 * 60 * 1000);
  assert.equal(fallback.maxPrincipalCount, 40);
});

test("server enforces upload quotas, TTL deletion, orphan cleanup, Codex turn limits, and Multi-API quotas over HTTP", async () => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-quota-http-"));
  const uploadDir = join(home, "uploads");
  await mkdir(uploadDir, { recursive: true, mode: 0o700 });

  // Place a stale managed orphan file and an unrelated file before server startup.
  const staleOrphan = join(uploadDir, "1700000000000-33333333-3333-4333-8333-333333333333-stale.txt");
  await writeFile(staleOrphan, "stale-content");
  const unrelatedExisting = join(uploadDir, "preexisting-user-file.txt");
  await writeFile(unrelatedExisting, "do-not-remove");
  const past = new Date(Date.now() - 60_000);
  await utimes(staleOrphan, past, past);
  await utimes(unrelatedExisting, past, past);

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      POCKET_UPLOAD_DIR: uploadDir,
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: password,
      DEVMOTER_UPLOAD_TTL_MS: "400",
      DEVMOTER_UPLOAD_IN_USE_GRACE_MS: "200",
      DEVMOTER_UPLOAD_ORPHAN_GRACE_MS: "400",
      DEVMOTER_UPLOAD_SWEEP_INTERVAL_MS: "1000",
      DEVMOTER_UPLOAD_MAX_FILE_BYTES: "2048",
      DEVMOTER_UPLOAD_MAX_PRINCIPAL_BYTES: "2500",
      DEVMOTER_UPLOAD_MAX_GLOBAL_BYTES: "5000",
      DEVMOTER_UPLOAD_MAX_PRINCIPAL_COUNT: "3",
      DEVMOTER_UPLOAD_MAX_GLOBAL_COUNT: "6",
      DEVMOTER_CODEX_MAX_ATTACHMENTS_PER_TURN: "2",
      DEVMOTER_CODEX_MAX_ATTACHMENT_BYTES_PER_TURN: "1800"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let opCounter = 0;
  let deviceCookie = "";
  const headers = (extra = {}) => ({
    authorization,
    origin,
    ...(deviceCookie ? { cookie: deviceCookie } : {}),
    "x-pocket-operation-id": `quota-op-${++opCounter}`,
    ...extra
  });

  try {
    await waitForReady(child);

    // Register a trusted device cookie for /api/codex/* access.
    const bootstrapRes = await fetch(`${origin}/api/devices/bootstrap`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ label: "attachment quota test device" })
    });
    assert.equal(bootstrapRes.status, 201);
    deviceCookie = String(bootstrapRes.headers.get("set-cookie") || "").split(";", 1)[0];
    assert.match(deviceCookie, /^devmoter_device=/);

    // Wait briefly for startup orphan cleanup; managed orphan is removed, unrelated file stays.
    for (let i = 0; i < 20 && await fileExists(staleOrphan); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(await fileExists(staleOrphan), false);
    assert.equal(await fileExists(unrelatedExisting), true);

    // 1. Normal upload succeeds and writes file.
    const payload1000 = `data:text/plain;base64,${Buffer.alloc(1000, 65).toString("base64")}`;
    const up1 = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ name: "one.txt", type: "text/plain", data: payload1000 })
    });
    assert.equal(up1.status, 200);
    const up1Body = await up1.json();
    assert.match(String(up1Body.uploadId || ""), /^[0-9a-f-]{36}$/i);

    const up2 = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ name: "two.txt", type: "text/plain", data: payload1000 })
    });
    assert.equal(up2.status, 200);
    const up2Body = await up2.json();

    const filesBeforeReject = await readdir(uploadDir);
    assert.equal(filesBeforeReject.length, 3);

    // 2. Principal storage quota exceeded (2000 + 1000 > 2500) is rejected with 413 without creating a file.
    const upQuotaExceeded = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ name: "three.txt", type: "text/plain", data: payload1000 })
    });
    assert.equal(upQuotaExceeded.status, 413);
    const quotaErr = await upQuotaExceeded.json();
    assert.equal(quotaErr.code, "ATTACHMENT_PRINCIPAL_QUOTA_EXCEEDED");
    assert.equal((await readdir(uploadDir)).length, 3);

    // 3. Codex turn/start total attachment bytes exceeded (1000 + 1000 > 1800) is rejected with 413.
    const turnBytesExceeded = await fetch(`${origin}/api/codex/rpc`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        method: "turn/start",
        params: {
          threadId: "thread-quota-test",
          input: [
            { type: "localImage", uploadId: up1Body.uploadId },
            { type: "localImage", uploadId: up2Body.uploadId }
          ]
        }
      })
    });
    assert.equal(turnBytesExceeded.status, 413);
    const turnErr = await turnBytesExceeded.json();
    assert.equal(turnErr.code, "ATTACHMENT_TURN_BYTES_LIMIT");

    // 4. Third small upload succeeds (within 2500 bytes, count=3), fourth hits count limit (429 + Retry-After).
    const payload100 = `data:text/plain;base64,${Buffer.alloc(100, 66).toString("base64")}`;
    const up3 = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ name: "small.txt", type: "text/plain", data: payload100 })
    });
    assert.equal(up3.status, 200);
    const up3Body = await up3.json();

    const upCountExceeded = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ name: "fourth.txt", type: "text/plain", data: payload100 })
    });
    assert.equal(upCountExceeded.status, 429);
    assert.equal(upCountExceeded.headers.get("retry-after"), "1");
    const countErr = await upCountExceeded.json();
    assert.equal(countErr.code, "ATTACHMENT_PRINCIPAL_COUNT_LIMIT");

    // 5. Codex turn/start attachment count limit (> 2) is rejected with 413.
    const turnCountExceeded = await fetch(`${origin}/api/codex/rpc`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        method: "turn/start",
        params: {
          threadId: "thread-quota-test",
          input: [
            { type: "localImage", uploadId: up1Body.uploadId },
            { type: "localImage", uploadId: up2Body.uploadId },
            { type: "localImage", uploadId: up3Body.uploadId }
          ]
        }
      })
    });
    assert.equal(turnCountExceeded.status, 413);
    assert.equal((await turnCountExceeded.json()).code, "ATTACHMENT_TURN_COUNT_LIMIT");

    // 6. Wait for TTL (400ms) to expire: old files are deleted and quota recovers.
    await new Promise(resolve => setTimeout(resolve, 550));
    const upAfterTtl = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ name: "fresh.txt", type: "text/plain", data: payload1000 })
    });
    assert.equal(upAfterTtl.status, 200);
    const upAfterTtlBody = await upAfterTtl.json();
    assert.equal((await readdir(uploadDir)).length, 2);
    assert.equal(await fileExists(unrelatedExisting), true);

    // 6b. DELETE /api/codex/upload/:id immediately deletes the file and frees quota.
    const delUpload = await fetch(`${origin}/api/codex/upload/${encodeURIComponent(upAfterTtlBody.uploadId)}`, {
      method: "DELETE",
      headers: headers()
    });
    assert.equal(delUpload.status, 200);
    assert.equal((await readdir(uploadDir)).length, 1);
    const delAgain = await fetch(`${origin}/api/codex/upload/${encodeURIComponent(upAfterTtlBody.uploadId)}`, {
      method: "DELETE",
      headers: headers()
    });
    assert.equal(delAgain.status, 404);

    // Expired uploadId is rejected on turn/start.
    const expiredRef = await fetch(`${origin}/api/codex/rpc`, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({
        method: "turn/start",
        params: {
          threadId: "thread-quota-test",
          input: [{ type: "localImage", uploadId: up1Body.uploadId }]
        }
      })
    });
    assert.equal(expiredRef.status, 400);

    // 7. Multi-API /api/llm/attachments enforces quota and recovers on DELETE.
    const imgIds = [];
    for (let i = 0; i < 3; i += 1) {
      const imgRes = await fetch(`${origin}/api/llm/attachments`, {
        method: "POST",
        headers: headers({
          "content-type": "image/png",
          "x-devmoter-file-name": `img-${i}.png`
        }),
        body: TINY_PNG
      });
      assert.equal(imgRes.status, 200);
      const imgBody = await imgRes.json();
      imgIds.push(imgBody.attachment.id);
    }

    const imgCountExceeded = await fetch(`${origin}/api/llm/attachments`, {
      method: "POST",
      headers: headers({
        "content-type": "image/png",
        "x-devmoter-file-name": "img-over.png"
      }),
      body: TINY_PNG
    });
    assert.equal(imgCountExceeded.status, 429);
    assert.equal((await imgCountExceeded.json()).code, "ATTACHMENT_PRINCIPAL_COUNT_LIMIT");

    const delRes = await fetch(`${origin}/api/llm/attachments/${encodeURIComponent(imgIds[0])}`, {
      method: "DELETE",
      headers: headers()
    });
    assert.equal(delRes.status, 200);

    const imgRecovered = await fetch(`${origin}/api/llm/attachments`, {
      method: "POST",
      headers: headers({
        "content-type": "image/png",
        "x-devmoter-file-name": "img-recovered.png"
      }),
      body: TINY_PNG
    });
    assert.equal(imgRecovered.status, 200);
  } finally {
    await stopServer(child);
    await rm(home, { recursive: true, force: true });
  }
});

test("server rejects concurrent uploads exceeding concurrency limit with 429 and recovers after completion", async () => {
  const http = await import("node:http");
  const home = await mkdtemp(join(tmpdir(), "devmoter-quota-conc-"));
  const uploadDir = join(home, "uploads");
  await mkdir(uploadDir, { recursive: true, mode: 0o700 });

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      POCKET_UPLOAD_DIR: uploadDir,
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: password,
      DEVMOTER_UPLOAD_MAX_CONCURRENT: "1",
      DEVMOTER_UPLOAD_MAX_CONCURRENT_PER_PRINCIPAL: "1"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForReady(child);

    const bootstrapRes = await fetch(`${origin}/api/devices/bootstrap`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "conc-bootstrap"
      },
      body: JSON.stringify({ label: "concurrency test device" })
    });
    assert.equal(bootstrapRes.status, 201);
    const deviceCookie = String(bootstrapRes.headers.get("set-cookie") || "").split(";", 1)[0];

    const fullBody = JSON.stringify({
      name: "slow.txt",
      type: "text/plain",
      data: `data:text/plain;base64,${Buffer.from("hello-concurrency").toString("base64")}`
    });
    const splitAt = Math.floor(fullBody.length / 2);

    // Hold the first upload open mid-body so its concurrency slot stays occupied.
    const slowReq = http.request(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        cookie: deviceCookie,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(fullBody)),
        "x-pocket-operation-id": "conc-slow-1"
      }
    });
    const slowResponsePromise = new Promise((resolve, reject) => {
      slowReq.on("response", res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      slowReq.on("error", reject);
    });
    slowReq.write(fullBody.slice(0, splitAt));
    await new Promise(resolve => setTimeout(resolve, 100));

    // Second concurrent upload must be rejected immediately with 429 + Retry-After.
    const blocked = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        cookie: deviceCookie,
        "content-type": "application/json",
        "x-pocket-operation-id": "conc-blocked-2"
      },
      body: fullBody
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "1");
    assert.equal((await blocked.json()).code, "ATTACHMENT_UPLOAD_CONCURRENCY_LIMIT");

    // Finish the first upload and confirm the slot is released for subsequent uploads.
    slowReq.end(fullBody.slice(splitAt));
    const slowResult = await slowResponsePromise;
    assert.equal(slowResult.status, 200);

    const afterRelease = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        cookie: deviceCookie,
        "content-type": "application/json",
        "x-pocket-operation-id": "conc-after-3"
      },
      body: fullBody
    });
    assert.equal(afterRelease.status, 200);
  } finally {
    await stopServer(child);
    await rm(home, { recursive: true, force: true });
  }
});
