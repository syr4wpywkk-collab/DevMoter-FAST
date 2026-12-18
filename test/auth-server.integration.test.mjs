import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalFixtureOwnerCookie } from "./helpers/local-owner-session.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const password = "integration-auth-password-1234";
const authorization = `Basic ${Buffer.from(`devmoter:${password}`).toString("base64")}`;

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForReady(child, timeoutMs = 8000) {
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`DevMoter auth test server did not become ready: ${output}`)), timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes("DevMoter FAST:")) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve();
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`DevMoter auth test server exited early with code ${code}: ${output}`));
    });
  });
}

test("server requires auth and exact Origin for mutations", async () => {
  const home = await mkdtemp(join(tmpdir(), "devmoter-auth-"));
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: password
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    await waitForReady(child);

    const auditFile = join(home, ".config", "opencode-pocket", "hook-audit.jsonl");
    await mkdir(dirname(auditFile), { recursive: true });
    await writeFile(auditFile, '{"hookId":"first","status":"completed"}\ngarbage\nnull\n{"hookId":"second","status":"blocked"}\n{"torn":');
    const automationState = await fetch(`${origin}/api/user-automation`, {
      headers: { authorization }
    });
    assert.equal(automationState.status, 200);
    assert.deepEqual((await automationState.json()).hookAudit, [
      { hookId: "first", status: "completed" },
      { hookId: "second", status: "blocked" }
    ]);

    const unauthenticated = await fetch(`${origin}/api/projects`);
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.headers.get("www-authenticate"), null);
    assert.equal(unauthenticated.headers.get("cache-control"), "no-store");
    const unauthenticatedPayload = await unauthenticated.json();
    assert.equal(unauthenticatedPayload.login, "/login.html");
    const unauthenticatedKnowledge = await fetch(`${origin}/api/knowledge/notes`);
    assert.equal(unauthenticatedKnowledge.status, 401);
    const knowledgeCrossOrigin = await fetch(`${origin}/api/knowledge/notes`, {
      method: "POST",
      headers: { authorization, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ title: "blocked" })
    });
    assert.equal(knowledgeCrossOrigin.status, 403);

    const rootRedirect = await fetch(origin + "/", { redirect: "manual" });
    assert.equal(rootRedirect.status, 302);
    assert.equal(rootRedirect.headers.get("location"), "/login.html");

    const wrong = await fetch(`${origin}/api/projects`, {
      headers: {
        authorization: `Basic ${Buffer.from("devmoter:wrong-password-value").toString("base64")}`
      }
    });
    assert.equal(wrong.status, 401);


    const unauthenticatedIntegrations = await fetch(`${origin}/api/integrations/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}"
    });
    assert.equal(unauthenticatedIntegrations.status, 401);

    const inventoryMissingOrigin = await fetch(`${origin}/api/integrations/status`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json"
      },
      body: "{}"
    });
    assert.equal(inventoryMissingOrigin.status, 403);

    const inventoryCrossOrigin = await fetch(`${origin}/api/integrations/status`, {
      method: "POST",
      headers: {
        authorization,
        origin: "https://evil.example",
        "content-type": "application/json"
      },
      body: "{}"
    });
    assert.equal(inventoryCrossOrigin.status, 403);

    const authenticatedIntegrations = await fetch(`${origin}/api/integrations/status`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "integration-status-test"
      },
      body: "{}"
    });
    assert.equal(authenticatedIntegrations.status, 200);
    const duplicateIntegrationStatus = await fetch(`${origin}/api/integrations/status`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "integration-status-test"
      },
      body: "{}"
    });
    assert.equal(duplicateIntegrationStatus.status, 409);
    assert.equal((await duplicateIntegrationStatus.json()).outcome, "unknown");
    const oversizedOperationId = await fetch(`${origin}/api/integrations/status`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "x".repeat(161)
      },
      body: "{}"
    });
    assert.equal(oversizedOperationId.status, 400);
    const integrationInventory = await authenticatedIntegrations.json();
    assert.equal(Array.isArray(integrationInventory.integrations), true);
    assert.equal(JSON.stringify(integrationInventory).includes('"bin"'), false);
    assert.equal(JSON.stringify(integrationInventory).includes("versionArgs"), false);

    const integrationMissingOrigin = await fetch(`${origin}/api/integrations/claude/launch`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json"
      },
      body: JSON.stringify({ projectId: "does-not-matter" })
    });
    assert.equal(integrationMissingOrigin.status, 403);

    const integrationCrossOrigin = await fetch(`${origin}/api/integrations/antigravity/remote/start`, {
      method: "POST",
      headers: {
        authorization,
        origin: "https://evil.example",
        "content-type": "application/json"
      },
      body: "{}"
    });
    assert.equal(integrationCrossOrigin.status, 403);

    const integrationSameOrigin = await fetch(`${origin}/api/integrations/claude/launch`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json"
      },
      body: JSON.stringify({ projectId: "missing-project" })
    });
    assert.equal(integrationSameOrigin.status, 500);
    const integrationError = await integrationSameOrigin.json();
    assert.equal(integrationError.error, "Integration operation failed");

    const authenticated = await fetch(`${origin}/api/projects`, {
      headers: { authorization }
    });
    assert.equal(authenticated.status, 200);
    assert.equal(authenticated.headers.get("cache-control"), "no-store");

    const unauthenticatedHost = await fetch(`${origin}/api/host`);
    assert.equal(unauthenticatedHost.status, 401);

    const hostResponse = await fetch(`${origin}/api/host`, {
      headers: { authorization }
    });
    assert.equal(hostResponse.status, 200);
    const hostSnapshot = await hostResponse.json();
    assert.equal(hostSnapshot.protocolVersion, "1.0");
    assert.equal(typeof hostSnapshot.host.id, "string");
    assert.equal(typeof hostSnapshot.host.platform, "string");
    assert.deepEqual(Object.keys(hostSnapshot.capabilities).sort(), [
      "agents", "browser", "files", "git", "notifications", "ports", "processes", "secrets", "services", "terminal"
    ]);
    assert.equal(JSON.stringify(hostSnapshot).includes(process.env.HOME || "/home/"), false);
    assert.equal(Object.hasOwn(hostSnapshot.host, "hostname"), false);

    const terminalSessionsUnauthorized = await fetch(`${origin}/api/terminal/sessions`);
    assert.equal(terminalSessionsUnauthorized.status, 401);
    const terminalSessionsUntrusted = await fetch(`${origin}/api/terminal/sessions`, { headers: { authorization } });
    assert.equal(terminalSessionsUntrusted.status, 403);
    const bootstrappedDevice = await fetch(`${origin}/api/devices/bootstrap`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "terminal-trusted-device-bootstrap"
      },
      body: JSON.stringify({ label: "terminal integration test" })
    });
    assert.equal(bootstrappedDevice.status, 201);
    const devicePayload = await bootstrappedDevice.json();
    const deviceCookie = String(bootstrappedDevice.headers.get("set-cookie") || "").split(";", 1)[0];
    assert.match(deviceCookie, /^devmoter_device=/);
    assert.equal(Object.hasOwn(devicePayload, "token"), false);
    assert.equal(Object.hasOwn(devicePayload.device, "tokenHash"), false);
    const unverifiedTerminal = await fetch(`${origin}/api/terminal/sessions`, { headers: { authorization, cookie: deviceCookie } });
    assert.equal(unverifiedTerminal.status, 403);
    assert.equal((await unverifiedTerminal.json()).error, "mfa-required");
    const ownerCookie = await createLocalFixtureOwnerCookie(home, origin);
    const elevatedCookie = `${deviceCookie}; ${ownerCookie}`;
    const terminalSessions = await fetch(`${origin}/api/terminal/sessions`, {
      headers: { authorization, cookie: elevatedCookie }
    });
    assert.equal(terminalSessions.status, 200);
    assert.deepEqual((await terminalSessions.json()).sessions, []);
    const knowledgeUntrusted = await fetch(`${origin}/api/knowledge/notes`, { headers: { authorization } });
    assert.equal(knowledgeUntrusted.status, 401);
    const knowledgeCreated = await fetch(`${origin}/api/knowledge/notes`, {
      method: "POST",
      headers: { authorization, cookie: deviceCookie, origin, "content-type": "application/json", "x-pocket-operation-id": "knowledge-create-test" },
      body: JSON.stringify({ title: "Auth boundary", content: "private note" })
    });
    assert.equal(knowledgeCreated.status, 201);
    const knowledgeNote = (await knowledgeCreated.json()).note;
    const knowledgeRead = await fetch(`${origin}/api/knowledge/notes/${encodeURIComponent(knowledgeNote.id)}`, { headers: { authorization, cookie: deviceCookie } });
    assert.equal(knowledgeRead.status, 200);
    assert.equal((await knowledgeRead.json()).note.content, "private note");
    const knowledgeDeleted = await fetch(`${origin}/api/knowledge/notes/${encodeURIComponent(knowledgeNote.id)}`, {
      method: "DELETE", headers: { authorization, cookie: elevatedCookie, origin, "x-pocket-operation-id": "knowledge-delete-test" }
    });
    assert.equal(knowledgeDeleted.status, 200);

    const templatesUntrusted = await fetch(`${origin}/api/prompt-templates`, { headers: { authorization } });
    assert.equal(templatesUntrusted.status, 401);
    const templateHeaders = id => ({ authorization, cookie: deviceCookie, origin, "content-type": "application/json", "x-pocket-operation-id": id });
    const templateCreated = await fetch(`${origin}/api/prompt-templates`, {
      method: "POST", headers: templateHeaders("prompt-template-create-test"),
      body: JSON.stringify({ name: "Review", description: "Code review", body: "Review {{file}}" })
    });
    assert.equal(templateCreated.status, 201);
    const template = (await templateCreated.json()).template;
    assert.equal(template.body, "Review {{file}}", "stored text is returned unexpanded");
    const templateUnknownProject = await fetch(`${origin}/api/prompt-templates`, {
      method: "POST", headers: templateHeaders("prompt-template-unknown-project-test"),
      body: JSON.stringify({ name: "X", body: "x", projectId: "not-a-registered-project" })
    });
    assert.equal(templateUnknownProject.status, 404);
    const templateExport = await fetch(`${origin}/api/prompt-templates/export`, { headers: { authorization, cookie: deviceCookie } });
    assert.equal(templateExport.status, 200);
    const templateBackup = await templateExport.json();
    assert.equal(templateBackup.templates.length, 1);
    const templateImportUntrusted = await fetch(`${origin}/api/prompt-templates/import`, {
      method: "POST", headers: { authorization, origin, "content-type": "application/json", "x-pocket-operation-id": "prompt-template-import-untrusted" },
      body: JSON.stringify({ backup: templateBackup })
    });
    assert.equal(templateImportUntrusted.status, 401);
    const templateImportInvalid = await fetch(`${origin}/api/prompt-templates/import`, {
      method: "POST", headers: templateHeaders("prompt-template-import-invalid"),
      body: JSON.stringify({ backup: { format: "something-else", templates: [] } })
    });
    assert.equal(templateImportInvalid.status, 400);
    const templateImportSkip = await fetch(`${origin}/api/prompt-templates/import`, {
      method: "POST", headers: templateHeaders("prompt-template-import-skip"),
      body: JSON.stringify({ backup: templateBackup })
    });
    assert.deepEqual(await templateImportSkip.json(), { imported: 0, overwritten: 0, skipped: [{ id: template.id, name: "Review", reason: "exists" }] });
    const templateDeleted = await fetch(`${origin}/api/prompt-templates/${encodeURIComponent(template.id)}`, {
      method: "DELETE", headers: templateHeaders("prompt-template-delete-test")
    });
    assert.equal(templateDeleted.status, 200);

    const terminalClaimMissingOrigin = await fetch(`${origin}/api/terminal/sessions/${"a".repeat(36)}/claim`, {
      method: "POST",
      headers: {
        authorization,
        cookie: deviceCookie,
        "content-type": "application/json",
        "x-devmoter-terminal-entry": "explicit",
        "x-pocket-operation-id": "terminal-claim-missing-origin"
      },
      body: "{}"
    });
    assert.equal(terminalClaimMissingOrigin.status, 403);

    const terminalClaimSameOrigin = await fetch(`${origin}/api/terminal/sessions/${"a".repeat(36)}/claim`, {
      method: "POST",
      headers: {
        authorization,
        cookie: elevatedCookie,
        origin,
        "content-type": "application/json",
        "x-devmoter-terminal-entry": "explicit",
        "x-pocket-operation-id": "terminal-claim-same-origin"
      },
      body: "{}"
    });
    assert.equal(terminalClaimSameOrigin.status, 404);

    const revokeTrustedDevice = await fetch(`${origin}/api/devices/${encodeURIComponent(devicePayload.device.id)}`, {
      method: "DELETE",
      headers: {
        authorization,
        cookie: deviceCookie,
        origin,
        "x-pocket-operation-id": "terminal-device-revoke"
      }
    });
    assert.equal(revokeTrustedDevice.status, 200);
    assert.match(String(revokeTrustedDevice.headers.get("set-cookie") || ""), /Max-Age=0/);
    const sessionsAfterDeviceRevoke = await fetch(`${origin}/api/terminal/sessions`, {
      headers: { authorization, cookie: deviceCookie }
    });
    assert.equal(sessionsAfterDeviceRevoke.status, 403);

    const automationUnauthenticated = await fetch(`${origin}/api/automation/projects`);
    assert.equal(automationUnauthenticated.status, 401);

    const automationProjects = await fetch(`${origin}/api/automation/projects`, {
      headers: { authorization }
    });
    assert.equal(automationProjects.status, 200);
    const automationProjectPayload = await automationProjects.json();
    assert.equal(Array.isArray(automationProjectPayload.projects), true);
    assert.equal(JSON.stringify(automationProjectPayload).includes('"path"'), false);

    const automationMutationMissingOrigin = await fetch(`${origin}/api/automation/tasks`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        project: "missing-project",
        agent: "build",
        task: "test",
        backend: "opencode"
      })
    });
    assert.equal(automationMutationMissingOrigin.status, 403);

    const automationMutationSameOrigin = await fetch(`${origin}/api/automation/tasks`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "automation-auth-boundary"
      },
      body: JSON.stringify({
        project: "missing-project",
        agent: "build",
        task: "test",
        backend: "opencode"
      })
    });
    assert.equal(automationMutationSameOrigin.status, 404);

    const upload = await fetch(`${origin}/api/codex/upload`, {
      method: "POST",
      headers: {
        authorization,
        cookie: elevatedCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "opaque-upload-test"
      },
      body: JSON.stringify({
        name: "tiny.txt",
        type: "text/plain",
        data: "data:text/plain;base64,aGVsbG8="
      })
    });
    assert.equal(upload.status, 200);
    const uploadPayload = await upload.json();
    assert.match(String(uploadPayload.uploadId || ""), /^[0-9a-f-]{36}$/i);
    assert.equal(Object.hasOwn(uploadPayload, "path"), false);

    const directPathAttachment = await fetch(`${origin}/api/codex/rpc`, {
      method: "POST",
      headers: {
        authorization,
        cookie: elevatedCookie,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "direct-path-rejection"
      },
      body: JSON.stringify({
        method: "turn/start",
        params: {
          threadId: "thread-does-not-matter",
          input: [{ type: "localImage", path: join(home, "not-an-upload-fixture.txt") }]
        }
      })
    });
    assert.equal(directPathAttachment.status, 400);
    const directPathPayload = await directPathAttachment.json();
    assert.match(String(directPathPayload.error || ""), /Direct attachment paths are not accepted/);

    const missingOrigin = await fetch(`${origin}/api/projects`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json"
      },
      body: JSON.stringify({ path: "" })
    });
    assert.equal(missingOrigin.status, 403);

    const sameOrigin = await fetch(`${origin}/api/projects`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json"
      },
      body: JSON.stringify({ path: "" })
    });
    assert.equal(sameOrigin.status, 400);
    const payload = await sameOrigin.json();
    assert.match(String(payload.error || ""), /Project path is required/);

    const projectDir = join(home, "markdown-project");
    const outsideFile = join(home, "outside-secret.txt");
    const outsideDir = join(home, "outside-dir");
    const outsideNestedMd = join(outsideDir, "README.md");
    await mkdir(projectDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(outsideFile, "untouched-secret", "utf8");
    await writeFile(outsideNestedMd, "untouched-dir-secret", "utf8");
    await symlink(outsideFile, join(projectDir, "README.md"));
    await symlink(outsideDir, join(projectDir, "docs"), "dir");
    const createdProject = await fetch(`${origin}/api/projects`, {
      method: "POST",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "register-markdown-project"
      },
      body: JSON.stringify({ path: projectDir, name: "Markdown Project" })
    });
    assert.equal(createdProject.status, 201);
    const { project } = await createdProject.json();
    const symlinkWrite = await fetch(`${origin}/api/projects/${encodeURIComponent(project.id)}/file`, {
      method: "PUT",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "write-symlink-markdown"
      },
      body: JSON.stringify({ path: "README.md", content: "# overwritten" })
    });
    assert.equal(symlinkWrite.status, 400);
    assert.equal(await readFile(outsideFile, "utf8"), "untouched-secret");

    const symlinkDirWrite = await fetch(`${origin}/api/projects/${encodeURIComponent(project.id)}/file`, {
      method: "PUT",
      headers: {
        authorization,
        origin,
        "content-type": "application/json",
        "x-pocket-operation-id": "write-symlink-dir-markdown"
      },
      body: JSON.stringify({ path: "docs/README.md", content: "# escaped dir write" })
    });
    assert.equal(symlinkDirWrite.status, 400);
    assert.equal(await readFile(outsideNestedMd, "utf8"), "untouched-dir-secret");
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      once(child, "exit"),
      new Promise(resolve => setTimeout(resolve, 1500))
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
});

test("server fails closed when DevMoter auth password is missing", async () => {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      POCKET_HOST: "127.0.0.1",
      POCKET_PORT: String(port),
      CODEX_BIN: "__devmoter_test_codex_not_started__",
      DEVMOTER_AUTH_PASSWORD: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk.toString(); });
  const [code] = await once(child, "exit");
  assert.notEqual(code, 0);
  assert.match(stderr, /DEVMOTER_AUTH_PASSWORD must be set to at least 16 characters/);
});
