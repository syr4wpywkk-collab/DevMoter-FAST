import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { createTerminalManager } from "../server/terminal.mjs";
import { TerminalSessionStore } from "../server/terminal-session-store.mjs";
import { spawn as spawnPty } from "node-pty";

const PASSWORD = "terminal-persistence-test-password";
const authorization = `Basic ${Buffer.from(`devmoter:${PASSWORD}`).toString("base64")}`;
const execFileAsync = promisify(execFile);

function request({ headers = {}, body = "" } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.headers = { authorization, ...headers };
  return req;
}

function response() {
  return {
    statusCode: null,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    getHeader(name) { return this.headers[name.toLowerCase()]; },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])));
    },
    end(body = "") { this.body = String(body); }
  };
}

function fakePty() {
  const child = new EventEmitter();
  child.writes = [];
  child.onData = listener => child.on("data", listener);
  child.onExit = listener => child.on("exit", listener);
  child.write = data => child.writes.push(data);
  child.resize = () => {};
  child.kill = signal => child.emit("exit", { exitCode: null, signal });
  return child;
}

function tmuxHarness() {
  const active = new Set();
  const calls = [];
  return {
    active,
    calls,
    async run(args) {
      calls.push(args);
      if (args[0] === "new-session") active.add(args[3]);
      else if (args[0] === "has-session" && !active.has(args[2])) throw new Error("missing session");
      else if (args[0] === "kill-session") active.delete(args[2]);
      return { stdout: args[0] === "list-sessions" ? [...active].join("\n") : "", stderr: "" };
    }
  };
}

function makeManager({ storeFile, tmux, children, authenticateDevice, isDeviceActive }) {
  return createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => ({ id, name: id, path: `/tmp/${id}` }),
    sessionStoreFile: storeFile,
    tmuxArgs: [],
    runTmux: tmux.run,
    authenticateDevice,
    isDeviceActive,
    spawnPty: (...args) => {
      const child = fakePty();
      children.push({ child, args });
      return child;
    }
  });
}

function fakeSocket() {
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.bufferedAmount = 0;
  socket.sent = [];
  socket.send = (data, callback) => {
    socket.sent.push(JSON.parse(data));
    callback?.();
  };
  socket.close = (code, reason) => {
    socket.closed = { code, reason };
    socket.readyState = 3;
    socket.emit("close");
  };
  socket.terminate = () => socket.close(1006, "terminated");
  return socket;
}

async function issueTicket(manager, id, headers) {
  const ticketResponse = response();
  await manager.issueSocketTicket(request({ headers }), ticketResponse, id);
  assert.equal(ticketResponse.statusCode, 201, ticketResponse.body);
  return JSON.parse(ticketResponse.body).ticket;
}

function fakeStreamResponse() {
  const res = new EventEmitter();
  res.statusCode = null;
  res.headers = {};
  res.chunks = [];
  res.ended = false;
  res.setHeader = function(name, value) { this.headers[name.toLowerCase()] = value; };
  res.writeHead = function(status, headers = {}) {
    this.statusCode = status;
    Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])));
  };
  res.write = function(chunk) { this.chunks.push(String(chunk)); };
  res.end = function() { this.ended = true; };
  return res;
}

test("persistent terminal survives manager restart and re-claim rotates its HttpOnly capability", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-persist-"));
  const storeFile = join(directory, "terminal-sessions.json");
  const tmux = tmuxHarness();
  const firstChildren = [];
  const first = makeManager({ storeFile, tmux, children: firstChildren });
  try {
    const createdResponse = response();
    await first.create(request({
      headers: { origin: "https://devmoter.example", "x-devmoter-terminal-entry": "explicit" },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "api-dev" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201);
    const created = JSON.parse(createdResponse.body);
    assert.equal(created.session.name, "api-dev");
    assert.equal(created.session.persistent, true);
    assert.equal(Object.hasOwn(created, "token"), false);
    const firstCookie = createdResponse.headers["set-cookie"][0];
    assert.match(firstCookie, /HttpOnly/);
    assert.match(firstCookie, /SameSite=Strict/);
    assert.match(firstCookie, /; Secure/);
    assert.match(firstCookie, /Max-Age=43200/);
    assert.equal(firstChildren[0].args[0], "tmux");
    const persisted = JSON.parse(await readFile(storeFile, "utf8"));
    assert.equal(persisted.sessions[0].name, "api-dev");
    assert.equal(persisted.sessions[0].cwd, "/tmp/project-a");
    assert.equal(Object.hasOwn(persisted.sessions[0], "token"), false);
    assert.equal((await stat(storeFile)).mode & 0o077, 0);

    first.shutdown();
    assert.equal(tmux.active.size, 1, "manager shutdown detaches without killing the tmux session");

    const secondChildren = [];
    const second = makeManager({ storeFile, tmux, children: secondChildren });
    try {
      const listResponse = response();
      await second.listSessions(request(), listResponse);
      assert.equal(listResponse.statusCode, 200);
      const listed = JSON.parse(listResponse.body).sessions;
      assert.equal(listed.length, 1);
      assert.equal(listed[0].status, "detached");
      assert.equal(listed[0].name, "api-dev");

      const id = listed[0].id;
      const claimResponse = response();
      await second.claimSession(request({
        headers: { origin: "https://devmoter.example", "x-devmoter-terminal-entry": "explicit" }
      }), claimResponse, id);
      assert.equal(claimResponse.statusCode, 200);
      assert.equal(Object.hasOwn(JSON.parse(claimResponse.body), "token"), false);
      const cookie = claimResponse.headers["set-cookie"][0];
      const tokenCookie = cookie.match(/^[^=]+=([^;]+)/)?.[1];
      assert.ok(tokenCookie);

      const oldCookie = firstCookie.split(";")[0];
      const oldAccess = response();
      await second.info(request({ headers: { cookie: oldCookie } }), oldAccess, id);
      assert.equal(oldAccess.statusCode, 403, "claim revokes the previous browser capability");

      const info = response();
      await second.info(request({ headers: { cookie: cookie.split(";")[0] } }), info, id);
      assert.equal(info.statusCode, 200);
      assert.equal(secondChildren[0].args[0], "tmux");
      assert.deepEqual(secondChildren[0].args[1].slice(0, 2), ["attach-session", "-t"]);

      const terminate = response();
      await second.close(request({ headers: { cookie: cookie.split(";")[0] } }), terminate, id);
      assert.equal(terminate.statusCode, 200);
      assert.equal(tmux.active.size, 0, "explicit termination stops the named tmux process");
      assert.match(terminate.headers["set-cookie"][0], /Max-Age=0/);
    } finally {
      second.shutdown();
    }
  } finally {
    first.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent terminal capabilities are bound to trusted devices and revoked with them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-device-owner-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const activeDevices = new Set([deviceA, deviceB]);
  const authenticateDevice = async req => {
    const id = req.headers["x-devmoter-device-token"];
    if (!activeDevices.has(id)) throw Object.assign(new Error("revoked"), { status: 401 });
    return { id };
  };
  const isDeviceActive = async id => activeDevices.has(id);
  const first = makeManager({ storeFile, tmux, children: [], authenticateDevice, isDeviceActive });
  let second;
  try {
    const createdResponse = response();
    await first.create(request({
      headers: {
        origin: "https://devmoter.example",
        "x-devmoter-device-token": deviceA,
        "x-devmoter-terminal-entry": "explicit"
      },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "owned-job" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201);
    const created = JSON.parse(createdResponse.body);
    const oldCookie = createdResponse.headers["set-cookie"][0].split(";")[0];
    const record = JSON.parse(await readFile(storeFile, "utf8")).sessions[0];
    assert.equal(record.ownerDeviceId, deviceA);

    first.shutdown();
    second = makeManager({ storeFile, tmux, children: [], authenticateDevice, isDeviceActive });
    const untrustedList = response();
    await second.listSessions(request(), untrustedList);
    assert.equal(untrustedList.statusCode, 403);

    const id = created.session.id;
    const claim = response();
    await second.claimSession(request({
      headers: {
        origin: "https://devmoter.example",
        "x-devmoter-device-token": deviceB,
        "x-devmoter-terminal-entry": "explicit"
      }
    }), claim, id);
    assert.equal(claim.statusCode, 200);
    const currentCookie = claim.headers["set-cookie"][0].split(";")[0];

    const oldDeviceAccess = response();
    await second.info(request({ headers: {
      cookie: currentCookie,
      "x-devmoter-device-token": deviceA
    } }), oldDeviceAccess, id);
    assert.equal(oldDeviceAccess.statusCode, 403);
    const staleCapability = response();
    await second.info(request({ headers: {
      cookie: oldCookie,
      "x-devmoter-device-token": deviceA
    } }), staleCapability, id);
    assert.equal(staleCapability.statusCode, 403);

    const ticketResponse = response();
    await second.issueSocketTicket(request({
      headers: {
        cookie: currentCookie,
        origin: "https://devmoter.example",
        "x-devmoter-device-token": deviceB
      }
    }), ticketResponse, id);
    assert.equal(ticketResponse.statusCode, 201);
    const { ticket } = JSON.parse(ticketResponse.body);
    const socketSession = await second.authorizeSocket(
      request(), id, ticket, "https://devmoter.example"
    );
    assert.equal(socketSession?.id, id);
    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.bufferedAmount = 0;
    socket.send = (_data, callback) => callback?.();
    socket.close = (code, reason) => {
      socket.closeCode = code;
      socket.closeReason = reason;
      socket.readyState = 3;
      socket.emit("close");
    };
    second.attachSocket(socketSession, socket);

    const termination = await second.revokeDeviceSessions(deviceB);
    assert.equal(termination.terminated, 1);
    assert.equal(socket.closeCode, 1008);
    assert.equal(socket.closeReason, "Trusted device revoked.");
    assert.equal(tmux.active.size, 0);
    activeDevices.delete(deviceB);
    const revokedDeviceList = response();
    await second.listSessions(request({ headers: { "x-devmoter-device-token": deviceB } }), revokedDeviceList);
    assert.equal(revokedDeviceList.statusCode, 403);
  } finally {
    first.shutdown();
    second?.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a terminal create already in flight cannot outlive device revocation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-create-revoke-race-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const deviceId = "33333333-3333-4333-8333-333333333333";
  const createStarted = new Promise(resolve => { tmux.onCreateStarted = resolve; });
  let releaseCreate;
  const createGate = new Promise(resolve => { releaseCreate = resolve; });
  const runTmux = async args => {
    if (args[0] === "new-session") {
      tmux.onCreateStarted();
      await createGate;
    }
    return tmux.run(args);
  };
  const children = [];
  const manager = createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => ({ id, name: id, path: `/tmp/${id}` }),
    sessionStoreFile: storeFile,
    tmuxArgs: [],
    runTmux,
    authenticateDevice: async () => ({ id: deviceId }),
    spawnPty: (...args) => {
      const child = fakePty();
      children.push({ child, args });
      return child;
    }
  });
  try {
    const res = response();
    const creating = manager.create(request({
      headers: {
        "x-devmoter-device-token": "opaque-device-token",
        "x-devmoter-terminal-entry": "explicit"
      },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "racing-job" })
    }), res);
    await createStarted;
    await manager.revokeDeviceSessions(deviceId);
    releaseCreate();
    await creating;
    assert.equal(res.statusCode, 403);
    assert.equal(tmux.active.size, 0);
    assert.equal(children.length, 0);
  } finally {
    releaseCreate();
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent sessions fail closed when the metadata file is broadly readable or malformed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-store-"));
  const file = join(directory, "sessions.json");
  try {
    const store = new TerminalSessionStore(file);
    await store.save([]);
    await chmod(file, 0o644);
    await assert.rejects(() => store.load(), /private regular file/);
    await chmod(file, 0o600);
    await writeFile(file, "not json", { mode: 0o600 });
    await assert.rejects(() => store.load(), /malformed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("device revocation kills managed tmux sessions if ownership metadata is corrupt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-revoke-corrupt-"));
  const storeFile = join(directory, "sessions.json");
  await writeFile(storeFile, "{bad json", { mode: 0o600 });
  const tmux = tmuxHarness();
  tmux.active.add(`devmoter-${"d".repeat(24)}`);
  const manager = makeManager({ storeFile, tmux, children: [] });
  try {
    const result = await manager.revokeDeviceSessions("11111111-1111-4111-8111-111111111111");
    assert.equal(result.terminated, 0);
    assert.equal(tmux.active.size, 0);
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("expired persistent sessions are terminated and removed from metadata on load", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-expired-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const id = "a".repeat(36);
  const tmuxName = "devmoter-" + "b".repeat(24);
  tmux.active.add(tmuxName);
  try {
    const store = new TerminalSessionStore(storeFile);
    await store.save([{
      id,
      name: "expired-job",
      projectId: "project",
      projectName: "project",
      cwd: "/tmp/project",
      tmuxName,
      tokenHash: "c".repeat(64),
      createdAt: Date.now() - 60_000,
      lastActivityAt: Date.now() - 60_000,
      expiresAt: Date.now() - 1
    }]);
    const manager = makeManager({ storeFile, tmux, children: [] });
    const responseValue = response();
    await manager.listSessions(request(), responseValue);
    assert.equal(responseValue.statusCode, 200);
    assert.deepEqual(JSON.parse(responseValue.body).sessions, []);
    assert.equal(tmux.active.has(tmuxName), false);
    assert.deepEqual((await store.load()), []);
    manager.shutdown();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent mode is unavailable unless private metadata storage is configured", async () => {
  const children = [];
  const manager = createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => ({ id, name: id, path: `/tmp/${id}` }),
    spawnPty: () => { const child = fakePty(); children.push(child); return child; }
  });
  const res = response();
  await manager.create(request({
    headers: { "x-devmoter-terminal-entry": "explicit" },
    body: JSON.stringify({ projectId: "project", persistent: true, name: "api" })
  }), res);
  assert.equal(res.statusCode, 501);
  assert.equal(children.length, 0);
  manager.shutdown();
});

test("metadata writes recover after a transient storage failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-store-retry-"));
  const blockedParent = join(directory, "not-a-directory");
  await writeFile(blockedParent, "block");
  const store = new TerminalSessionStore(join(blockedParent, "sessions.json"));
  try {
    await assert.rejects(store.save([]));
    await rm(blockedParent);
    await mkdir(blockedParent);
    await store.save([]);
    assert.deepEqual(await store.load(), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("real tmux session remains usable after the DevMoter manager detaches", {
  skip: spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-tmux-smoke-"));
  const storeFile = join(directory, "sessions.json");
  const socketName = `devmoter-m15-${process.pid}-${Date.now().toString(36)}`;
  const tmuxArgs = ["-L", socketName];
  const runTmux = args => execFileAsync("tmux", args, { timeout: 5000, maxBuffer: 64 * 1024 });
  const options = {
    authPassword: PASSWORD,
    resolveProject: async id => ({ id, name: id, path: directory }),
    sessionStoreFile: storeFile,
    shell: "/bin/sh",
    tmuxArgs,
    runTmux,
    spawnPty
  };
  const first = createTerminalManager(options);
  let second;
  let socket;
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await first.create(request({
      headers: { origin, "x-devmoter-terminal-entry": "explicit" },
      body: JSON.stringify({ projectId: "smoke", name: "smoke", persistent: true })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const created = JSON.parse(createdResponse.body);
    const initialCookie = createdResponse.headers["set-cookie"][0].split(";")[0];
    const sessionId = created.session.id;
    const tmuxName = JSON.parse(await readFile(storeFile, "utf8")).sessions[0].tmuxName;
    await runTmux([...tmuxArgs, "has-session", "-t", tmuxName]);
    first.shutdown();

    second = createTerminalManager(options);
    const claim = response();
    await second.claimSession(request({
      headers: { origin, "x-devmoter-terminal-entry": "explicit" }
    }), claim, sessionId);
    assert.equal(claim.statusCode, 200);
    const cookie = claim.headers["set-cookie"][0].split(";")[0];
    assert.notEqual(cookie, initialCookie);

    const ticketResponse = response();
    await second.issueSocketTicket(request({ headers: { origin, cookie } }), ticketResponse, sessionId);
    assert.equal(ticketResponse.statusCode, 201);
    const { ticket } = JSON.parse(ticketResponse.body);
    const session = await second.authorizeSocket(request(), sessionId, ticket, origin);
    assert.ok(session?.process, "reattachment must create a tmux PTY client");

    socket = new EventEmitter();
    socket.readyState = 1;
    socket.bufferedAmount = 0;
    socket.sent = [];
    socket.send = (data, callback) => { socket.sent.push(JSON.parse(data)); callback?.(); };
    socket.close = (code, reason) => { socket.closed = { code, reason }; socket.emit("close"); };
    socket.terminate = () => socket.emit("close");
    second.attachSocket(session, socket, 0);

    const input = response();
    await second.input(request({
      headers: { cookie },
      body: JSON.stringify({ data: "printf 'M15_PERSIST_OK\\n'\r" })
    }), input, sessionId);
    assert.equal(input.statusCode, 200);
    const deadline = Date.now() + 5000;
    while (!socket.sent.some(item => String(item.data || "").includes("M15_PERSIST_OK")) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(socket.sent.some(item => String(item.data || "").includes("M15_PERSIST_OK")));

    const terminate = response();
    await second.close(request({ headers: { cookie } }), terminate, sessionId);
    assert.equal(terminate.statusCode, 200);
    await assert.rejects(() => runTmux([...tmuxArgs, "has-session", "-t", tmuxName]));
  } finally {
    if (socket && !socket.closed) socket.close(1000, "test cleanup");
    second?.shutdown();
    first.shutdown();
    await runTmux([...tmuxArgs, "kill-server"]).catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});

test("claiming a persistent terminal disconnects previous device sockets and strips server auth secrets from PTY env", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-claim-revoke-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const authenticateDevice = async req => {
    const id = req.headers["x-devmoter-device-token"];
    return id ? { id } : null;
  };
  const previousAuthPassword = process.env.DEVMOTER_AUTH_PASSWORD;
  const previousAuthToken = process.env.DEVMOTER_AUTH_TOKEN;
  const previousOpenAiKey = process.env.OPENAI_API_KEY;
  const previousGithubToken = process.env.GITHUB_TOKEN;
  const previousClientSecret = process.env.CUSTOM_CLIENT_SECRET;
  const previousPrivateKey = process.env.SSH_PRIVATE_KEY;
  const previousCredentials = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const previousQwenHome = process.env.QWEN_HOME;
  process.env.DEVMOTER_AUTH_PASSWORD = "super-secret-owner-password";
  process.env.DEVMOTER_AUTH_TOKEN = "super-secret-auth-token";
  process.env.OPENAI_API_KEY = "sk-test-openai-secret";
  process.env.GITHUB_TOKEN = "ghp_test_github_token";
  process.env.CUSTOM_CLIENT_SECRET = "client-secret-value";
  process.env.SSH_PRIVATE_KEY = "private-key-material";
  process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/service-account.json";
  process.env.QWEN_HOME = "/tmp/qwen-config-home";
  const manager = makeManager({ storeFile, tmux, children, authenticateDevice });
  try {
    const origin = "https://devmoter.example";
    const createdResponse = response();
    await manager.create(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceA,
        "x-devmoter-terminal-entry": "explicit"
      },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "claim-test" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201);
    const childEnv = children[0].args[2].env;
    assert.equal(childEnv.DEVMOTER_AUTH_PASSWORD, undefined);
    assert.equal(childEnv.DEVMOTER_AUTH_TOKEN, undefined);
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
    assert.equal(childEnv.GITHUB_TOKEN, undefined);
    assert.equal(childEnv.CUSTOM_CLIENT_SECRET, undefined);
    assert.equal(childEnv.SSH_PRIVATE_KEY, undefined);
    assert.equal(childEnv.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(childEnv.QWEN_HOME, "/tmp/qwen-config-home");
    assert.ok(childEnv.PATH);
    assert.ok(childEnv.TERM);

    const sessionId = JSON.parse(createdResponse.body).session.id;
    const cookieA = createdResponse.headers["set-cookie"][0].split(";")[0];

    const ticketResponse = response();
    await manager.issueSocketTicket(request({
      headers: { origin, cookie: cookieA, "x-devmoter-device-token": deviceA }
    }), ticketResponse, sessionId);
    const { ticket } = JSON.parse(ticketResponse.body);
    const session = await manager.authorizeSocket(request(), sessionId, ticket, origin);
    assert.ok(session);

    const socket = new EventEmitter();
    socket.readyState = 1;
    socket.bufferedAmount = 0;
    socket.send = () => {};
    socket.close = (code, reason) => { socket.closed = { code, reason }; socket.emit("close"); };
    socket.terminate = () => socket.emit("close");
    manager.attachSocket(session, socket, 0);

    const claimResponse = response();
    await manager.claimSession(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceB,
        "x-devmoter-terminal-entry": "explicit"
      }
    }), claimResponse, sessionId);
    assert.equal(claimResponse.statusCode, 200);
    assert.equal(socket.closed?.code, 1008);
  } finally {
    const restore = (key, value) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    };
    restore("DEVMOTER_AUTH_PASSWORD", previousAuthPassword);
    restore("DEVMOTER_AUTH_TOKEN", previousAuthToken);
    restore("OPENAI_API_KEY", previousOpenAiKey);
    restore("GITHUB_TOKEN", previousGithubToken);
    restore("CUSTOM_CLIENT_SECRET", previousClientSecret);
    restore("SSH_PRIVATE_KEY", previousPrivateKey);
    restore("GOOGLE_APPLICATION_CREDENTIALS", previousCredentials);
    restore("QWEN_HOME", previousQwenHome);
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent terminal websocket disconnect releases its attach client and reconnect uses the output cursor", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-disconnect-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  const manager = makeManager({ storeFile, tmux, children });
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await manager.create(request({
      headers: { origin, "x-devmoter-terminal-entry": "explicit" },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "disconnect-test" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const id = JSON.parse(createdResponse.body).session.id;
    const cookie = createdResponse.headers["set-cookie"][0].split(";")[0];

    const ticket = await issueTicket(manager, id, { origin, cookie });
    const authorized = await manager.authorizeSocket(request(), id, ticket, origin);
    assert.ok(authorized);
    const firstSocket = fakeSocket();
    assert.equal(manager.attachSocket(authorized, firstSocket, 0), true);
    children[0].child.emit("data", "before-disconnect\r\n");
    assert.ok(firstSocket.sent.some(item => item.data === "before-disconnect\r\n"));
    const cursor = authorized.seq;

    firstSocket.close(1000, "Client detached.");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(authorized.sockets.size, 0);
    assert.equal(authorized.listeners.size, 0);
    assert.equal(authorized.process, null);
    assert.equal(authorized.closed, false);
    assert.equal(tmux.active.size, 1);

    const reconnectTicket = await issueTicket(manager, id, { origin, cookie });
    assert.equal(children.length, 1);
    const reauthorized = await manager.authorizeSocket(request(), id, reconnectTicket, origin);
    assert.ok(reauthorized);
    assert.equal(children.length, 2);
    const secondSocket = fakeSocket();
    assert.equal(manager.attachSocket(reauthorized, secondSocket, cursor), true);
    assert.equal(secondSocket.sent.some(item => item.data === "before-disconnect\r\n"), false);
    children[1].child.emit("data", "after-reconnect\r\n");
    const reconnectedOutput = secondSocket.sent.find(item => item.data === "after-reconnect\r\n");
    assert.ok(reconnectedOutput);
    assert.ok(reconnectedOutput.seq > cursor);

    const closeResponse = response();
    await manager.close(request({ headers: { cookie } }), closeResponse, id);
    assert.equal(closeResponse.statusCode, 200, closeResponse.body);
    assert.equal(tmux.active.size, 0);
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent terminal claim invalidates stale socket authorization and input/output access", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-claim-boundary-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const authenticateDevice = async req => {
    const id = req.headers["x-devmoter-device-token"];
    return id ? { id } : null;
  };
  const manager = makeManager({ storeFile, tmux, children, authenticateDevice });
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await manager.create(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceA,
        "x-devmoter-terminal-entry": "explicit"
      },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "claim-boundary" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const id = JSON.parse(createdResponse.body).session.id;
    const cookieA = createdResponse.headers["set-cookie"][0].split(";")[0];
    const deviceAHeaders = { origin, cookie: cookieA, "x-devmoter-device-token": deviceA };

    const liveTicket = await issueTicket(manager, id, deviceAHeaders);
    const liveAuthorization = await manager.authorizeSocket(request(), id, liveTicket, origin);
    assert.ok(liveAuthorization);
    const liveSocket = fakeSocket();
    liveSocket.close = (code, reason) => {
      liveSocket.closed = { code, reason };
      liveSocket.readyState = 2;
    };
    assert.equal(manager.attachSocket(liveAuthorization, liveSocket, 0), true);

    const upgradeTicket = await issueTicket(manager, id, deviceAHeaders);
    const upgradeAuthorization = await manager.authorizeSocket(request(), id, upgradeTicket, origin);
    assert.ok(upgradeAuthorization);
    const unusedTicket = await issueTicket(manager, id, deviceAHeaders);

    const claimResponse = response();
    await manager.claimSession(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceB,
        "x-devmoter-terminal-entry": "explicit"
      }
    }), claimResponse, id);
    assert.equal(claimResponse.statusCode, 200, claimResponse.body);
    const cookieB = claimResponse.headers["set-cookie"][0].split(";")[0];
    assert.equal(liveSocket.closed?.code, 1008);

    const writeCount = children[0].child.writes.length;
    const sentCount = liveSocket.sent.length;
    liveSocket.emit("message", Buffer.from(JSON.stringify({ type: "input", data: "stale-input\r" })));
    children[0].child.emit("data", "post-claim-output\r\n");
    assert.equal(children[0].child.writes.length, writeCount);
    assert.equal(liveSocket.sent.length, sentCount);

    assert.equal(await manager.authorizeSocket(request(), id, unusedTicket, origin), null);
    const lateSocket = fakeSocket();
    assert.equal(manager.attachSocket(upgradeAuthorization, lateSocket, 0), false);
    assert.equal(lateSocket.closed?.code, 1008);
    assert.equal(lateSocket.sent.length, 0);

    liveSocket.emit("close");
    await new Promise(resolve => setImmediate(resolve));
    const deviceBHeaders = { origin, cookie: cookieB, "x-devmoter-device-token": deviceB };
    const reconnectTicket = await issueTicket(manager, id, deviceBHeaders);
    const reconnectAuthorization = await manager.authorizeSocket(request(), id, reconnectTicket, origin);
    assert.ok(reconnectAuthorization);
    const reconnectSocket = fakeSocket();
    assert.equal(manager.attachSocket(reconnectAuthorization, reconnectSocket, 0), true);

    const closeResponse = response();
    await manager.close(request({ headers: { cookie: cookieB, "x-devmoter-device-token": deviceB } }), closeResponse, id);
    assert.equal(closeResponse.statusCode, 200, closeResponse.body);
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent terminal re-attachment is denied when the project binding changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-project-boundary-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  let projectPath = "/tmp/project-a";
  let registered = true;
  const manager = createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => {
      if (!registered) throw new Error("project is not registered");
      return { id, name: id, path: projectPath };
    },
    sessionStoreFile: storeFile,
    tmuxArgs: [],
    runTmux: tmux.run,
    spawnPty: (...args) => {
      const child = fakePty();
      children.push({ child, args });
      return child;
    }
  });
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await manager.create(request({
      headers: { origin, "x-devmoter-terminal-entry": "explicit" },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "project-boundary" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const id = JSON.parse(createdResponse.body).session.id;
    const cookie = createdResponse.headers["set-cookie"][0].split(";")[0];

    projectPath = "/tmp/project-elsewhere";
    const movedInfo = response();
    await manager.info(request({ headers: { cookie } }), movedInfo, id);
    assert.equal(movedInfo.statusCode, 409);
    const movedTicket = response();
    await manager.issueSocketTicket(request({ headers: { origin, cookie } }), movedTicket, id);
    assert.equal(movedTicket.statusCode, 409);

    projectPath = "/tmp/project-a";
    const restoredInfo = response();
    await manager.info(request({ headers: { cookie } }), restoredInfo, id);
    assert.equal(restoredInfo.statusCode, 200);

    registered = false;
    const removedInfo = response();
    await manager.info(request({ headers: { cookie } }), removedInfo, id);
    assert.equal(removedInfo.statusCode, 409);
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("in-flight terminal input loses authorization when a claim completes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-input-claim-race-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  let delayProjectRead = false;
  let projectReadStarted;
  let releaseProjectRead;
  const readStarted = new Promise(resolve => { projectReadStarted = resolve; });
  const projectReadGate = new Promise(resolve => { releaseProjectRead = resolve; });
  const manager = createTerminalManager({
    authPassword: PASSWORD,
    resolveProject: async id => {
      if (delayProjectRead) {
        delayProjectRead = false;
        projectReadStarted();
        await projectReadGate;
      }
      return { id, name: id, path: `/tmp/${id}` };
    },
    sessionStoreFile: storeFile,
    tmuxArgs: [],
    runTmux: tmux.run,
    authenticateDevice: async req => {
      const id = req.headers["x-devmoter-device-token"];
      return id ? { id } : null;
    },
    spawnPty: (...args) => {
      const child = fakePty();
      children.push({ child, args });
      return child;
    }
  });
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await manager.create(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceA,
        "x-devmoter-terminal-entry": "explicit"
      },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "input-claim-race" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const id = JSON.parse(createdResponse.body).session.id;
    const cookieA = createdResponse.headers["set-cookie"][0].split(";")[0];

    delayProjectRead = true;
    const inputResponse = response();
    const pendingInput = manager.input(request({
      headers: { cookie: cookieA, "x-devmoter-device-token": deviceA },
      body: JSON.stringify({ data: "stale-input\r" })
    }), inputResponse, id);
    await readStarted;

    const claimResponse = response();
    await manager.claimSession(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceB,
        "x-devmoter-terminal-entry": "explicit"
      }
    }), claimResponse, id);
    assert.equal(claimResponse.statusCode, 200, claimResponse.body);
    const cookieB = claimResponse.headers["set-cookie"][0].split(";")[0];
    releaseProjectRead();
    await pendingInput;

    assert.equal(inputResponse.statusCode, 403);
    assert.deepEqual(children[0].child.writes, []);
    assert.equal(children.length, 1);

    const acceptedInput = response();
    await manager.input(request({
      headers: { cookie: cookieB, "x-devmoter-device-token": deviceB },
      body: JSON.stringify({ data: "current-input\r" })
    }), acceptedInput, id);
    assert.equal(acceptedInput.statusCode, 200, acceptedInput.body);
    assert.equal(children.length, 2);
    assert.deepEqual(children[1].child.writes, ["current-input\r"]);

    const closeResponse = response();
    await manager.close(request({ headers: { cookie: cookieB, "x-devmoter-device-token": deviceB } }), closeResponse, id);
    assert.equal(closeResponse.statusCode, 200, closeResponse.body);
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent terminal claim removes stream subscriptions and detaches the attach process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-stream-claim-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  const deviceA = "11111111-1111-4111-8111-111111111111";
  const deviceB = "22222222-2222-4222-8222-222222222222";
  const authenticateDevice = async req => {
    const id = req.headers["x-devmoter-device-token"];
    return id ? { id } : null;
  };
  const manager = makeManager({ storeFile, tmux, children, authenticateDevice });
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await manager.create(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceA,
        "x-devmoter-terminal-entry": "explicit"
      },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "stream-claim" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const id = JSON.parse(createdResponse.body).session.id;
    const cookieA = createdResponse.headers["set-cookie"][0].split(";")[0];
    const ticket = await issueTicket(manager, id, {
      origin,
      cookie: cookieA,
      "x-devmoter-device-token": deviceA
    });
    const authorized = await manager.authorizeSocket(request(), id, ticket, origin);
    assert.ok(authorized);

    const streamRequest = request({
      headers: { cookie: cookieA, "x-devmoter-device-token": deviceA }
    });
    const streamResponse = fakeStreamResponse();
    await manager.stream(streamRequest, streamResponse, id);
    assert.equal(streamResponse.statusCode, 200);
    assert.equal(authorized.listeners.size, 1);
    assert.ok(authorized.process);

    const claimResponse = response();
    await manager.claimSession(request({
      headers: {
        origin,
        "x-devmoter-device-token": deviceB,
        "x-devmoter-terminal-entry": "explicit"
      }
    }), claimResponse, id);
    assert.equal(claimResponse.statusCode, 200, claimResponse.body);
    const cookieB = claimResponse.headers["set-cookie"][0].split(";")[0];
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(streamResponse.ended, true);
    assert.equal(authorized.listeners.size, 0);
    assert.equal(authorized.process, null);
    assert.equal(authorized.closed, false);
    assert.equal(tmux.active.size, 1);

    const reconnectStreamRequest = request({
      headers: { cookie: cookieB, "x-devmoter-device-token": deviceB }
    });
    const reconnectStreamResponse = fakeStreamResponse();
    await manager.stream(reconnectStreamRequest, reconnectStreamResponse, id);
    assert.equal(reconnectStreamResponse.statusCode, 200);
    assert.equal(children.length, 2);
    reconnectStreamRequest.emit("close");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(authorized.listeners.size, 0);
    assert.equal(authorized.process, null);

    const closeResponse = response();
    await manager.close(request({ headers: { cookie: cookieB, "x-devmoter-device-token": deviceB } }), closeResponse, id);
    assert.equal(closeResponse.statusCode, 200, closeResponse.body);
    assert.equal(children.length, 2, "closing a detached session must not spawn another attach process");
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("persistent attach client exit verifies the tmux boundary before closing the session", async () => {
  const directory = await mkdtemp(join(tmpdir(), "devmoter-terminal-client-exit-"));
  const storeFile = join(directory, "sessions.json");
  const tmux = tmuxHarness();
  const children = [];
  const manager = makeManager({ storeFile, tmux, children });
  const origin = "https://devmoter.example";
  try {
    const createdResponse = response();
    await manager.create(request({
      headers: { origin, "x-devmoter-terminal-entry": "explicit" },
      body: JSON.stringify({ projectId: "project-a", persistent: true, name: "client-exit" })
    }), createdResponse);
    assert.equal(createdResponse.statusCode, 201, createdResponse.body);
    const id = JSON.parse(createdResponse.body).session.id;
    const cookie = createdResponse.headers["set-cookie"][0].split(";")[0];
    const ticket = await issueTicket(manager, id, { origin, cookie });
    const authorized = await manager.authorizeSocket(request(), id, ticket, origin);
    assert.ok(authorized);

    children[0].child.emit("exit", { exitCode: 1, signal: null });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(authorized.process, null);
    assert.equal(authorized.closed, false);
    assert.equal(tmux.active.size, 1);

    const reconnectTicket = await issueTicket(manager, id, { origin, cookie });
    const reauthorized = await manager.authorizeSocket(request(), id, reconnectTicket, origin);
    assert.ok(reauthorized);
    assert.equal(children.length, 2);

    tmux.active.clear();
    children[1].child.emit("exit", { exitCode: 0, signal: null });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(authorized.closed, true);
    assert.equal(authorized.exitCode, 0);
    assert.match(authorized.output.at(-1).data, /terminal exited with code 0/);

    const replayTicket = await issueTicket(manager, id, { origin, cookie });
    const replayAuthorization = await manager.authorizeSocket(request(), id, replayTicket, origin);
    assert.ok(replayAuthorization);
    const replaySocket = fakeSocket();
    assert.equal(manager.attachSocket(replayAuthorization, replaySocket, 0), true);
    assert.ok(replaySocket.sent.some(item => /terminal exited with code 0/.test(String(item.data || ""))));
    assert.equal(replaySocket.closed?.code, 1000);

    const store = new TerminalSessionStore(storeFile);
    const deadline = Date.now() + 1000;
    while ((await store.load()).length !== 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.deepEqual(await store.load(), []);
  } finally {
    manager.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});
