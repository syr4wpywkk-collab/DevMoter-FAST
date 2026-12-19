import { accessLevel, checkWorkspaceAccess } from "./server/access-policy.mjs";
import { isIP } from "node:net";
import { createOfficeStore, OFFICE_LIMITS } from "./server/office/store.mjs";
import { createOfficeAi } from "./server/office/ai.mjs";
import http from "node:http";
import { accessSync, constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { MIMEType } from "node:util";
import { CodexBridge } from "./server/codex-bridge.mjs";
import { DevinBridge } from "./server/devin-bridge.mjs";
import { createCliMemoryModeController } from "./server/cli-memory-mode.mjs";
import { OpenCodeManager } from "./server/opencode-manager.mjs";
import { inspectKnownClis, launchCode } from "./server/cli-launch.mjs";
import { buildOpenCodeProviderCatalog, PROVIDER_CATALOG_TTL_MS } from "./src/opencode-provider-catalog.mjs";
import { canonicalOpenCodeEvent, createSseReader, lastAssistantText, lastTurnFailure, OPENCODE_API_V2, parseDevMoterPrompt, parsePermissionDecision, parseQuestionAnswers } from "./server/opencode-adapter.mjs";
import { createOpenCodeClient } from "./server/opencode-api.mjs";
import { createOpenCodeFreeOnlyGuard, formatFreeOnlyErrorBody, OpenCodeFreeOnlyError, parseFreeOnlyEnv } from "./server/opencode-free-only.mjs";
import { fetchGithubRepo, githubStatus, listGithubBranches, listGithubRepos, openGithubRepo } from "./server/github.mjs";
import { assertSafeMarkdownRelativePath, CONTROL_CHARS, createUploadPath, decodeUploadDataUrl, isInsideHome, isAllowedCodexRpc, codexRpcAuthorityOverride, validateCodexRpcParams, validateDevinRpcRequest, normalizeNewProjectPath, readDistStaticFile, resolveAuthorizedUploadPath } from "./server/security-helpers.mjs";
import { buildProxyResponseHeaders, isTextualProxyMediaType, PROXY_SECURITY_HEADERS, staticSecurityHeaders } from "./server/security-headers.mjs";
import { applyBaselineSecurityHeaders } from "./server/response-security.mjs";
import {
  DEFAULT_HISTORY_PAYLOAD_MAX_BYTES,
  DEFAULT_SSE_EVENT_MAX_BYTES,
  enforcePayloadSizeLimit,
  sanitizeInlineImages
} from "./server/inline-image-guard.mjs";
import { createHostValidator, parseAllowedHosts } from "./server/host-validation.mjs";
import { createFixedWindowLimiter } from "./server/rate-limit.mjs";
import { writeFileNoFollow } from "./server/safe-file.mjs";
import { createOperationRegistry, normalizeOperationId } from "./server/operation-registry.mjs";
import {
  captureIdempotentResponse,
  createOpenCodeIdempotencyStore,
  extractIdempotencyKey,
  replayIdempotentResponse,
  resolveIdempotencyPrincipal
} from "./server/opencode-idempotency.mjs";
import { getFileDiff, getGitStatus, listChangedFiles } from "./server/git-workspace.mjs";
import { createSessionControl } from "./server/session-control.mjs";
import { createTaskWorkflow } from "./server/task-workflow.mjs";
import { createOidcRelyingParty, oidcConfigFromEnv } from "./integration/os/src/oidc-client.mjs";
import { createDevWorkflowService } from "./server/dev-workflows.mjs";
import { createUserAutomationService, userAutomationPolicy } from "./server/user-automation.mjs";
import { createAdvancedApi } from "./server/advanced-api.mjs";
import { assertExternalBackendExecutionAllowed, externalBackendSandboxPolicy } from "./server/advanced-features.mjs";
import { createTerminalManager } from "./server/terminal.mjs";
import { installTerminalWebSocketEndpoint } from "./server/terminal-websocket.mjs";
import { createProjectIndex } from "./server/project-index.mjs";
import { createSafetyService } from "./server/safety.mjs";
import { createSystemFeatures, deviceSessionCookie } from "./server/system-features.mjs";
import { createMobileLoginHandler, configuredMobileOrigin } from "./server/mobile-login.mjs";
import { createAuthAudit } from "./server/auth-audit.mjs";
import { createHostAdapter } from "./server/host/adapters.mjs";
import { createAutomationApi, AUTOMATION_API_VERSION } from "./server/automation-api.mjs";
import { createAttachmentQuotaManager, createUploadConcurrencyLimiter, readAttachmentQuotaConfig, resolveAttachmentPrincipal } from "./server/attachment-quota.mjs";
import { verifyUploadAttachment } from "./server/attachment-format.mjs";
import { readFileBytesBounded, streamRequestToFile } from "./server/stream-upload.mjs";
import { ControlPlane } from "./server/control-plane.mjs";
import { createWorkspaceControl, handleWorkspaceControlRequest } from "./server/workspace-control.mjs";
import { handleBrowserApiRequest } from "./server/browser-api.mjs";
import { remoteBrowserHostCapability } from "./server/browser-session.mjs";
import {
  BROWSER_AGENT_PATH,
  browserMcpClientConfig,
  createBrowserAgentLauncher,
  createBrowserAgentTokens,
  bindBrowserAgentRevocation,
  createBrowserAudit,
  handleBrowserAgentRequest
} from "./server/browser-agent.mjs";
import { createBrowserSocketTickets, installBrowserWebSocketEndpoint } from "./server/browser-websocket.mjs";
import { PasskeyAuth } from "./server/passkey-auth.mjs";
import { normalizeProxyRoutePath } from "./server/opencode-proxy-path.mjs";
import { createSessionModeMap, isAdapterOwnedRoute, isDirectMutationRoute, isReadOnlyMode, isSessionAgentRoute, isSessionCreateRoute, modeFromAgent, parseAgentMode, readOnlyToolsFor, resolveEffectiveAgentMode, sessionIdFromOpenCodePath } from "./server/agent-mode-policy.mjs";
import { classifyProxyRoute } from "./server/proxy-route-policy.mjs";
import {
  OPENCODE_RELAY_DEFAULTS,
  createConcurrencyLimiter,
  parsePositiveIntEnv,
  readBoundedBody,
  resolveOpenCodeRouteBodyLimit
} from "./server/relay-request-limits.mjs";
import {
  assertAuthPassword,
  assertSafeHttpBind,
  isLoopbackAddress,
  isLoopbackHost,
  parseBasicAuthorization,
  requireSameOriginMutation,
  resolveLocalAddress
} from "./server/auth.mjs";
import { createBasicAuthGuard, createClientIpResolver, parseTrustedProxies } from "./server/auth-guard.mjs";
import { OidcAuth } from "./server/oidc-auth.mjs";
import { ExternalAuth } from "./server/external-auth.mjs";
import { createStreamingBufferRedactor, createStreamingTextRedactor, redactLogText, redactSecretsInText } from "./server/secret-redaction.mjs";
import { QwenChatError, createQwenRunRegistry, handleQwenChatRequest, isQwenId, publicQwenChatError } from "./server/qwen-chat.mjs";
import { installQwenProvider, listQwenModels, publicQwenModelError, publicQwenModelList, publicQwenPresets, resolveQwenModelSelection } from "./server/qwen-models.mjs";
import { antigravityRemoteAction, integrationChildEnv, launchIntegration, listIntegrations, publicIntegrationError } from "./server/integrations.mjs";
import { createAntigravityAdapter, isAntigravityRunId, publicAntigravityError } from "./server/antigravity-adapter.mjs";
import { AntigravitySettingsError, createAntigravitySettingsStore } from "./server/antigravity-settings.mjs";
import { MULTI_API_PRESETS, assertVaultProviderDestination, createMultiApiStore, publicMultiApiProviders, reasoningCapabilityFor, runMultiApiChat, testMultiApiProvider } from "./server/multi-api.mjs";
import { createMultiApiAttachmentStore } from "./server/multi-api-attachments.mjs";
import { createSecretStore } from "./server/secret-store.mjs";
import { createSecretVaultApi } from "./server/secret-vault-api.mjs";
import { createKnowledgeStore } from "./server/knowledge-store.mjs";
import { createKnowledgeApi } from "./server/knowledge-api.mjs";
import { createPromptTemplateStore } from "./server/prompt-template-store.mjs";
import { createPromptTemplateApi, isPromptTemplatePath } from "./server/prompt-template-api.mjs";
import { createAgentRunService } from "./server/agent-run-service.mjs";
import { createAgentRunApi } from "./server/agent-run-api.mjs";
import { createSetupStatus } from "./server/setup/engine.mjs";
import { executeInstallPlan, previewInstallPlan, SetupPlanError } from "./server/setup/plan.mjs";
import { catalogFor, CATALOG_VERSION } from "./server/tools-ai/catalog.mjs";
import { createDispatcher } from "./server/tools-ai/dispatcher.mjs";
import { createRunStore } from "./server/tools-ai/run-store.mjs";
import { createToolsAiService } from "./server/tools-ai/service.mjs";
import { boundedProviderFetch, PLANNER_CANCELLATION } from "./server/tools-ai/planner.mjs";
import { safeText } from "./server/tools-ai/projection.mjs";
import { errorMessage, rpcErrorMessage } from "./server/error-message.mjs";
import {
  bindClientLifecycle,
  cancelResponseBody,
  fetchWithConnectTimeout,
  parseTimeoutMs,
  readStreamWithIdleTimeout,
  writeWithBackpressure
} from "./server/sse-upstream.mjs";
import {
  canDeliverCodexEvent,
  canDeliverOpenCodeEvent,
  createSseScope,
  createSseSubscriptionManager,
  isScopeRevoked
} from "./server/sse-access-control.mjs";

const sseSubscriptions = createSseSubscriptionManager();

function resolveSseRequestScope(req) {
  let params = null;
  try {
    params = new URL(req.url || "/", "http://127.0.0.1").searchParams;
  } catch {
    params = null;
  }
  const principalId = req.authSession?.principalId
    ?? req.authUser?.id
    ?? req.auth?.subject
    ?? req.headers?.["x-devmoter-principal"]
    ?? null;
  const projectId = req.headers?.["x-pocket-project-id"]
    ?? params?.get("projectId")
    ?? null;
  const sessionId = params?.get("sessionId") ?? null;
  const threadId = params?.get("threadId") ?? null;
  return createSseScope({
    principalId,
    allowedProjects: projectId ? [projectId] : null,
    allowedSessions: sessionId ? [sessionId] : null,
    allowedThreads: threadId ? [threadId] : null
  });
}

const OPENCODE_URL = process.env.OPENCODE_URL || "http://127.0.0.1:49374";
const OPENCODE_USERNAME = process.env.OPENCODE_SERVER_USERNAME || "opencode";
const OPENCODE_PASSWORD = process.env.OPENCODE_SERVER_PASSWORD || "";
const OPENCODE_SSE_CONNECT_TIMEOUT_MS = parseTimeoutMs(process.env.OPENCODE_SSE_CONNECT_TIMEOUT_MS, 15_000);
const OPENCODE_SSE_IDLE_TIMEOUT_MS = parseTimeoutMs(process.env.OPENCODE_SSE_IDLE_TIMEOUT_MS, 300_000);
// Hoisted openCodeHeaders() and setOpenCodeSessionMode() are only invoked per request, after module init.
const openCode = createOpenCodeClient({
  baseUrl: OPENCODE_URL,
  headers: openCodeHeaders,
  onSessionCreated: (session, body) => {
    const id = typeof session?.id === "string" ? session.id : "";
    if (!id) return;
    const mode = modeFromAgent(session?.agent) || parseAgentMode(session?.mode) || modeFromAgent(body?.agent) || "build";
    setOpenCodeSessionMode(id, mode);
  }
});
const fetchOpenCodeJson = openCode.fetchJson;
const DEVMOTER_AUTH_USERNAME = process.env.DEVMOTER_AUTH_USERNAME || "devmoter";
const DEVMOTER_AUTH_PASSWORD = assertAuthPassword(process.env.DEVMOTER_AUTH_PASSWORD || "");
const DEVMOTER_PUBLIC_ORIGIN = process.env.DEVMOTER_PUBLIC_ORIGIN || "";
const DEVMOTER_TRUSTED_PROXIES = parseTrustedProxies(process.env.DEVMOTER_TRUST_PROXY);
const PASSKEY_REQUIRED = process.env.DEVMOTER_PASSKEY_REQUIRED === "1";
const AUTH_SESSION_TTL_DAYS = Number(process.env.DEVMOTER_AUTH_SESSION_TTL_DAYS || 30);
if (!Number.isFinite(AUTH_SESSION_TTL_DAYS) || AUTH_SESSION_TTL_DAYS < 1 || AUTH_SESSION_TTL_DAYS > 90) {
  throw new Error("DEVMOTER_AUTH_SESSION_TTL_DAYS must be between 1 and 90 days");
}
const AUTH_CONFIG = {
  username: DEVMOTER_AUTH_USERNAME,
  password: DEVMOTER_AUTH_PASSWORD
};
const basicAuthGuard = createBasicAuthGuard({
  expectedUsername: AUTH_CONFIG.username,
  expectedPassword: AUTH_CONFIG.password,
  trustedProxies: DEVMOTER_TRUSTED_PROXIES
});
const validateRequestHost = createHostValidator({
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  allowedHosts: parseAllowedHosts(process.env.DEVMOTER_ALLOWED_HOSTS)
});
// The GitHub webhook is reachable without login, so bound how often it can
// make the server read and verify a body.
const webhookClientIp = createClientIpResolver({ trustedProxies: DEVMOTER_TRUSTED_PROXIES });
const takeWebhookSlot = createFixedWindowLimiter({ windowMs: 60_000, perKey: 120, global: 600 });
const REDACTED_SECRETS = [
  OPENCODE_PASSWORD,
  OPENCODE_PASSWORD ? Buffer.from(`${OPENCODE_USERNAME}:${OPENCODE_PASSWORD}`).toString("base64") : "",
  DEVMOTER_AUTH_PASSWORD,
  DEVMOTER_AUTH_PASSWORD ? Buffer.from(`${DEVMOTER_AUTH_USERNAME}:${DEVMOTER_AUTH_PASSWORD}`).toString("base64") : "",
  process.env.DEVMOTER_MICROSOFT_CLIENT_SECRET
].filter(Boolean);
const OPENCODE_DIRECTORY =
  process.env.OPENCODE_DIRECTORY ||
  process.env.CODEX_CWD ||
  process.env.HOME ||
  process.cwd();
const PORT = Number(process.env.POCKET_PORT || 8787);
const HOST = process.env.POCKET_HOST || "127.0.0.1";
assertSafeHttpBind(HOST, process.env);
const DIST = fileURLToPath(new URL("./dist/", import.meta.url));
// The login page is plain static source (not processed by Vite), so it is served
// straight from public/: sign-in works before the first build, and in tests.
const LOGIN_ASSETS = new Map([
  ["/login.html", fileURLToPath(new URL("./public/login.html", import.meta.url))],
  ["/login.js", fileURLToPath(new URL("./public/login.js", import.meta.url))],
  ["/pair.html", fileURLToPath(new URL("./public/pair.html", import.meta.url))],
  ["/pair.js", fileURLToPath(new URL("./public/pair.js", import.meta.url))]
]);
const HOME_DIR = process.env.HOME || process.cwd();
const UPLOAD_DIR = process.env.POCKET_UPLOAD_DIR || join(HOME_DIR, ".local", "state", "opencode-pocket", "uploads");
const PROJECT_CONFIG_DIR = join(HOME_DIR, ".config", "opencode-pocket");
const externalAuth = new ExternalAuth({
  configDir: PROJECT_CONFIG_DIR,
  githubClientId: process.env.DEVMOTER_GITHUB_CLIENT_ID || "",
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  sessionTtlMs: AUTH_SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
  pairedDeviceActive: id => systemFeatures.isDeviceActive(id),
  pairedDeviceMatches: async (id, req) => (await systemFeatures.authenticate(req, { optional: true }))?.id === id
});
const oidcAuth = new OidcAuth({
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  microsoftClientId: process.env.DEVMOTER_MICROSOFT_CLIENT_ID, microsoftClientSecret: process.env.DEVMOTER_MICROSOFT_CLIENT_SECRET,
  microsoftTenant: process.env.DEVMOTER_MICROSOFT_TENANT || "common",
  getOwnerSessionById: (ownerId, id, host) => externalAuth.sessionById(ownerId, id, new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, ""))
});
const PROJECTS_FILE = join(PROJECT_CONFIG_DIR, "projects.json");
const MULTI_API_FILE = join(PROJECT_CONFIG_DIR, "llm-providers.json");
const SECRET_VAULT_FILE = join(HOME_DIR, ".local", "share", "devmoter-fast", "secrets", "vault.json");
const MULTI_API_IMAGE_DIR = join(HOME_DIR, ".local", "share", "devmoter", "api-chat-images");
const PROJECT_FILE_LIMIT = 1024 * 1024;
const PROJECT_SCAN_LIMIT = 200;
const OPERATION_TTL_MS = 10 * 60 * 1000;
const OPERATION_MAX_ENTRIES = 1000;
const operationRegistry = createOperationRegistry({
  ttlMs: OPERATION_TTL_MS,
  maxEntries: OPERATION_MAX_ENTRIES
});
const openCodeIdempotency = createOpenCodeIdempotencyStore({
  ttlMs: OPERATION_TTL_MS,
  maxEntries: OPERATION_MAX_ENTRIES
});
const multiApiVaultMigrations = new Set();
const attachmentQuotaConfig = readAttachmentQuotaConfig(process.env);
const uploadConcurrencyLimiter = createUploadConcurrencyLimiter({
  maxConcurrent: attachmentQuotaConfig.maxConcurrent,
  maxConcurrentPerPrincipal: attachmentQuotaConfig.maxConcurrentPerPrincipal
});
const uploadRegistry = createAttachmentQuotaManager({
  uploadDir: UPLOAD_DIR,
  ...attachmentQuotaConfig
});
void uploadRegistry.sweep({ includeOrphans: true }).catch(error => {
  console.warn("upload attachment cleanup failed", redactLog(errorMessage(error)));
});
uploadRegistry.startPeriodicSweep();
const openCodeSessionModes = createSessionModeMap();
const cliMemoryMode = createCliMemoryModeController({
  filePath: join(PROJECT_CONFIG_DIR, "cli-runtime-mode.json"),
  env: process.env
});
const codex = new CodexBridge({
  bin: process.env.CODEX_BIN || "codex",
  cwd: process.env.CODEX_CWD || process.cwd(),
  onDemand: cliMemoryMode.isEnabled(),
  idleTimeoutMs: cliMemoryMode.getConfig().idleTimeoutMs
});
const devin = new DevinBridge({
  bin: process.env.DEVIN_BIN || "devin",
  cwd: process.env.DEVIN_CWD || process.env.CODEX_CWD || process.cwd(),
  onDemand: cliMemoryMode.isEnabled(),
  idleTimeoutMs: cliMemoryMode.getConfig().idleTimeoutMs
});
const openCodeManager = new OpenCodeManager({
  bin: process.env.OPENCODE_BIN || "opencode",
  baseUrl: OPENCODE_URL,
  username: OPENCODE_USERNAME,
  password: OPENCODE_PASSWORD,
  directory: OPENCODE_DIRECTORY,
  onDemand: cliMemoryMode.isEnabled(),
  idleTimeoutMs: cliMemoryMode.getConfig().idleTimeoutMs,
  probeHealth: () => probeOpenCodeHealth(),
  hasActiveSessions: async () => {
    const active = await openCode.active().catch(() => null);
    return Boolean(active && typeof active === "object" && Object.keys(active).length > 0);
  }
});
cliMemoryMode.registerBackend("codex", codex);
cliMemoryMode.registerBackend("devin", devin);
cliMemoryMode.registerBackend("opencode", openCodeManager);
void cliMemoryMode.load().catch(error => {
  console.error("CLI low-memory mode load failed", redactLog(errorMessage(error)));
});
// Browser MCP processes reach this server over loopback only, with a short-lived agent token.
const BROWSER_AGENT_BASE_URL = `http://${HOST === "::1" ? "[::1]" : HOST === "localhost" || HOST.startsWith("127.") ? HOST : "127.0.0.1"}:${PORT}`;
const BROWSER_MCP_CLI = fileURLToPath(new URL("./cli/devmoter.mjs", import.meta.url));
const browserAgentTokens = createBrowserAgentTokens();
const browserAudit = createBrowserAudit({
  filePath: join(PROJECT_CONFIG_DIR, "browser-audit.jsonl"),
  onError: error => console.error("Browser audit write failed", redactLog(errorMessage(error)))
});
const browserAgentLauncher = createBrowserAgentLauncher({
  tokens: browserAgentTokens,
  stateDir: PROJECT_CONFIG_DIR,
  baseUrl: BROWSER_AGENT_BASE_URL,
  cliPath: BROWSER_MCP_CLI,
  enabled: () => process.env.DEVMOTER_BROWSER_AUTOMATION === "1",
  isDeviceActive: deviceId => systemFeatures.isDeviceActive(deviceId)
});
const agentRunService = createAgentRunService({
  filePath: join(PROJECT_CONFIG_DIR, "agent-runs.json"),
  codex,
  resolveProject: id => getProjectById(id),
  assertExecutionAllowed: () => assertExternalBackendExecutionAllowed("codex"),
  browserAgent: browserAgentLauncher
});
void agentRunService.ready().catch(error => {
  console.error("Agent run service initialization failed", redactLog(errorMessage(error)));
});
const multiApiStore = createMultiApiStore({ filePath: MULTI_API_FILE, env: process.env });
const qwenRuns = createQwenRunRegistry();
const antigravity = createAntigravityAdapter({
  bin: process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy",
  workspaceRoots: async () => (await readProjectRegistry()).map(project => project.path),
  sessionFile: join(PROJECT_CONFIG_DIR, "antigravity-sessions.json"),
  auditFile: join(PROJECT_CONFIG_DIR, "antigravity-audit.jsonl"),
  redact: value => redactText(value),
  maxConcurrentRuns: Number(process.env.ANTIGRAVITY_MAX_CONCURRENCY || 2)
});
const antigravitySettings = createAntigravitySettingsStore({
  filePath: join(PROJECT_CONFIG_DIR, "antigravity-settings.json")
});
const secretStore = createSecretStore({ filePath: SECRET_VAULT_FILE });
const multiApiAttachmentTtlMs = Math.max(
  60 * 1000,
  Number.parseInt(String(process.env.DEVMOTER_MULTI_API_ATTACHMENT_TTL_MS || ""), 10) ||
    Math.max(24 * 60 * 60 * 1000, attachmentQuotaConfig.ttlMs)
);
const multiApiAttachmentQuota = createAttachmentQuotaManager({
  uploadDir: MULTI_API_IMAGE_DIR,
  ...attachmentQuotaConfig,
  ttlMs: multiApiAttachmentTtlMs
});
const multiApiAttachments = createMultiApiAttachmentStore({
  directory: MULTI_API_IMAGE_DIR,
  maxAgeMs: multiApiAttachmentTtlMs
});
void multiApiAttachments.cleanup().catch(error => {
  console.warn("multi-api attachment cleanup failed", redactLog(errorMessage(error)));
});
const multiApiCleanupTimer = setInterval(() => {
  void multiApiAttachmentQuota.sweep().catch(() => {});
  void multiApiAttachments.cleanup().catch(() => {});
}, attachmentQuotaConfig.sweepIntervalMs);
if (typeof multiApiCleanupTimer.unref === "function") multiApiCleanupTimer.unref();
const passkeys = new PasskeyAuth({
  configDir: PROJECT_CONFIG_DIR, publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  sessionResolver: req => externalAuth.session(req),
  sessionIssuer: req => externalAuth.passkeyLogin(req),
  ownerAuthorized: async req => { try { await requireOwner(req); return true; } catch { return false; } }
});
let userAutomation = null;
const controlPlane = new ControlPlane({
  configDir: PROJECT_CONFIG_DIR,
  executeTask: executeControlTask,
  redact: value => redactText(value),
  resolveProject: id => getProjectById(id),
  onLifecycle: ({ event, run }) => {
    void controlPlane.dispatchEvent("devmoter.lifecycle", event, {
      runId: run?.id ?? null,
      kind: run?.kind ?? null,
      status: run?.status ?? null,
      endedAt: run?.endedAt ?? null
    }).catch(error => {
      console.error("Control-plane lifecycle dispatch failed", redactLog(errorMessage(error)));
    });
  }
});
const workspaceControl = createWorkspaceControl({
  stateDir: PROJECT_CONFIG_DIR,
  resolveProject: getProjectById
});
void workspaceControl.loadPolicy().catch(error => {
  console.error("Workspace policy load failed", redactLog(errorMessage(error)));
});
const advancedApi = createAdvancedApi({
  homeDir: HOME_DIR,
  configDir: PROJECT_CONFIG_DIR,
  getProjectById
});bindBrowserAgentRevocation(browserAgentTokens, () => advancedApi.remoteBrowser);

const taskWorkflow = createTaskWorkflow({ homeDir: HOME_DIR, getProjectById });
const devWorkflows = createDevWorkflowService({
  homeDir: HOME_DIR,
  codex,
  projectResolver: getProjectById,
  configDir: PROJECT_CONFIG_DIR
});
userAutomation = createUserAutomationService({
  configDir: PROJECT_CONFIG_DIR,
  resolveProject: getProjectById,
  executeTask: executeControlTask,
  runVerification: (projectId, options) => devWorkflows.runVerification(projectId, options)
});
const SAFETY_PERMISSION_FILE = join(PROJECT_CONFIG_DIR, "remembered-approvals.json");
const PROJECT_INDEX_DIR = join(HOME_DIR, ".local", "state", "opencode-pocket", "project-indexes");
const safety = createSafetyService({
  permissionFile: SAFETY_PERMISSION_FILE,
  loopThreshold: Number(process.env.DEVMOTER_LOOP_THRESHOLD || 3),
  loopWindow: Number(process.env.DEVMOTER_LOOP_WINDOW || 20),
  summarizerModel: process.env.DEVMOTER_CONTEXT_SUMMARIZER_MODEL || null
});
const projectIndex = createProjectIndex({
  stateDir: PROJECT_INDEX_DIR,
  resolveProject: getProjectById
});
function executableAvailable(name) {
  if (process.platform === "win32") return false;
  for (const directory of String(process.env.PATH || "").split(delimiter).filter(Boolean)) {
    try {
      accessSync(join(directory, name), fsConstants.X_OK);
      return true;
    } catch {
      // Keep optional host tools from blocking server startup.
    }
  }
  return false;
}
const tmuxAvailable = executableAvailable("tmux");
const terminal = createTerminalManager({
  resolveProject: getProjectById,
  authPassword: DEVMOTER_AUTH_PASSWORD,
  ownerAuthenticated: req => externalAuth.session(req),
  shell: process.env.SHELL,
  sessionStoreFile: tmuxAvailable ? join(PROJECT_CONFIG_DIR, "terminal-sessions.json") : undefined,
  authenticateDevice: req => systemFeatures.authenticate(req),
  isDeviceActive: deviceId => systemFeatures.isDeviceActive(deviceId)
});
const hostRuntime = createHostAdapter({
  platform: process.platform,
  architecture: process.arch,
  env: process.env,
  capabilities: {
      terminal: terminal.configured
      ? {
          state: "available",
          features: ["pty", "ndjson-stream", "websocket", "resize", "project-cwd", ...(tmuxAvailable ? ["named-persistent-sessions"] : [])]
        }
      : { state: "unavailable", reason: "terminal_auth_not_configured" },
    files: { state: "available", features: ["registered-projects", "markdown-edit"] },
    git: { state: "available", features: ["status", "diff", "reviewed-changes"] },
    agents: { state: "available", features: ["codex", "opencode", "antigravity"] },
    notifications: { state: "available", features: ["web-push", "agent-state"] },
    secrets: { state: "available", features: ["encrypted-at-rest", "project-bindings", "metadata-api"] },
    browser: remoteBrowserHostCapability({ env: process.env })
  }
});
const browserSocketTickets = createBrowserSocketTickets();
const systemFeatures = createSystemFeatures({
  stateDir: PROJECT_CONFIG_DIR,
  appRoot: process.cwd(),
  getProjects: readProjectRegistry,
  getBackendHealth: async () => {
    const [openCode, codexHealth] = await Promise.all([opencodeHealth(), codex.health()]);
    return { opencode: openCode, codex: codexHealth };
  },
  host: HOST,
  version: process.env.DEVMOTER_VERSION || "0.2.0",
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  trustedProxies: DEVMOTER_TRUSTED_PROXIES,
  onDeviceRevoked: deviceId => {
    terminal.revokeDeviceSessions(deviceId);
    browserSocketTickets.revokeDevice(deviceId);
    browserAgentTokens.revokeDevice(deviceId);
    void advancedApi.remoteBrowser.stopDevice(deviceId);
  }
});
let authAuditErrorLogged = false;
const authAudit = createAuthAudit({
  url: process.env.DEVMOTER_BASE_URL || "",
  apiKey: process.env.DEVMOTER_BASE_API_KEY || "",
  database: process.env.DEVMOTER_BASE_DATABASE || "app",
  onError: error => {
    if (authAuditErrorLogged) return;
    authAuditErrorLogged = true;
    console.error("Sign-in history could not reach DevMoter Base", redactLog(errorMessage(error)));
  }
});
const auditSignIn = (req, method, outcome) => { void authAudit.record({ method, outcome, local: systemFeatures.isLocalBootstrapRequest(req) }); };
// A sign-in that still needs the Passkey check is recorded when that check succeeds.
const auditSignInSuccess = async (req, method, assurance) => { if (!await stepUpRequired(req, { assurance })) auditSignIn(req, method, "success"); };
const MOBILE_QR_LOGIN = Boolean(!PASSKEY_REQUIRED && isLoopbackHost(HOST) && configuredMobileOrigin(DEVMOTER_PUBLIC_ORIGIN));
const mobileLogin = createMobileLoginHandler({
  origin: configuredMobileOrigin(DEVMOTER_PUBLIC_ORIGIN),
  enabled: !PASSKEY_REQUIRED && isLoopbackHost(HOST),
  localRequest: req => systemFeatures.isLocalBootstrapRequest(req),
  clientIp: createClientIpResolver({ trustedProxies: DEVMOTER_TRUSTED_PROXIES }),
  readJson, json, jsonWithCookie,
  issueSession: async req => {
    const issued = await systemFeatures.issueMobileLoginDevice();
    const session = await externalAuth.createSession(req, { provider: "paired-device", subject: issued.device.id, name: "Paired mobile device" }, { assurance: "paired-device" });
    auditSignIn(req, "paired-device", "success");
    return [session.cookie, deviceSessionCookie(req, issued.token, undefined, { publicOrigin: DEVMOTER_PUBLIC_ORIGIN, trustedProxies: DEVMOTER_TRUSTED_PROXIES })];
  }
});
const toolsAiStore = createRunStore({ filePath: join(PROJECT_CONFIG_DIR, "tools-ai-runs.json") });
void toolsAiStore.ready().catch(error => console.error("Tools AI store initialization failed", redactLog(errorMessage(error))));
const prepareToolsAiChat = async (payload, identity, options = {}) => {
    const project = payload.projectId ? await getProjectById(payload.projectId) : null;
    const providers = await multiApiStore.listResolved();
    const selected = providers.find(p => p.id === payload.providerId);
    if (!selected || !selected.models.includes(payload.model)) throw new Error("API Chatでplanner provider / modelを設定してください。");
    let provider = selected;
    if (selected.secretRef) {
      if (!project || selected.projectId !== project.id) throw Object.assign(new Error("Vault provider project mismatch"), { status: 403 });
      const resolved = await authorizeVaultProviderReference(identity.req, { ...selected, projectId: project.id }, { resolveValue: true });
      provider = { ...selected, apiKey: resolved.value, secretRef: "" };
    }
    if (!provider.apiKey) throw new Error("Planner providerのcredentialが未設定です。API Chat設定を確認してください。");
    let reasoning = "auto";
    if (options.requireReasoning) {
      const capability = reasoningCapabilityFor(provider, payload.model)?.reasoning;
      if (!capability?.supported) {
        throw Object.assign(new Error("Office AIでは推論対応モデルのみ利用できます。API Chat設定で能力情報を確認してください。"), { status: 400 });
      }
      if (capability.mode === "switchable") {
        const effort = capability.effort || "high";
        // Custom metadata may qualify a model for Office, but must not add
        // a provider transport mode that normal chat does not support.
        const [catalogEntry] = publicMultiApiProviders([provider]);
        if (catalogEntry?.reasoningModes.includes(effort)) reasoning = effort;
      }
    }
    const context = { project, hostId: (await hostRuntime.info()).id, deviceId: identity.deviceId,
      backend: "tools-ai-read", permissions: ["project-read", "host-observation"],
      planner: { providerId: provider.id, providerName: provider.name, model: payload.model, baseUrl: provider.baseUrl, cancellationCapability: PLANNER_CANCELLATION } };
    const secrets = [...REDACTED_SECRETS, ...providers.map(p => p.apiKey).filter(Boolean), provider.apiKey];
    return { context, secrets, chat: async (messages, signal) => {
      if (selected.secretRef) await authorizeVaultProviderReference(identity.req, { ...selected, projectId: project.id });
      const response = await runMultiApiChat([provider], { providerId: provider.id, model: payload.model, messages, reasoning }, boundedProviderFetch, { signal });
      return response.message.content;
    } };
  };
const toolsAiService = createToolsAiService({
  store: toolsAiStore,
  dispatch: createDispatcher({ resolveProject: getProjectById, gitStatus: getGitStatus,
    changedFiles: listChangedFiles, fileDiff: getFileDiff, index: projectIndex,
    readMarkdown: readProjectMarkdown, diagnostics: () => systemFeatures.diagnostics() }),
  authorize: async (context, identity) => {
    if (context.hostId !== (await hostRuntime.info()).id) throw new Error("Host scope changed");
    if (context.deviceId && !await systemFeatures.isDeviceActive(context.deviceId)) throw Object.assign(new Error("Device authorization revoked"), { status: 403 });
    if (identity.session && !await externalAuth.session(identity.req)) throw Object.assign(new Error("Owner session expired"), { status: 401 });
    if (context.project) {
      const current = await getProjectById(context.project.id);
      if (current.path !== context.project.path) throw new Error("Project scope changed");
    }
  },
  prepareChat: prepareToolsAiChat
});
const officeStore = createOfficeStore({ rootDir: join(PROJECT_CONFIG_DIR, "office") });
const officeAi = createOfficeAi({ store: officeStore,
  prepareChat: (payload, identity) => prepareToolsAiChat(payload, identity, { requireReasoning: true }),
  authorize: async (context, identity) => {
    if (identity.session && !await externalAuth.session(identity.req)) throw Object.assign(new Error("Owner session expired"), { status: 401 });
    if (context.deviceId && !await systemFeatures.isDeviceActive(context.deviceId)) throw Object.assign(new Error("Device authorization revoked"), { status: 403 });
  }
});
const secretVaultApi = createSecretVaultApi({
  store: secretStore,
  authenticateDevice: req => systemFeatures.authenticate(req),
  resolveProject: getProjectById
});
const knowledgeStore = createKnowledgeStore({
  rootDir: join(HOME_DIR, ".local", "share", "devmoter-fast", "knowledge"),
  getProjectById
});
const knowledgeApi = createKnowledgeApi({
  store: knowledgeStore,
  authenticateDevice: req => systemFeatures.authenticate(req),
  claimOperation
});
const promptTemplateApi = createPromptTemplateApi({
  store: createPromptTemplateStore({
    rootDir: join(HOME_DIR, ".local", "share", "devmoter-fast", "prompt-templates"),
    getProjectById
  }),
  authenticateDevice: req => systemFeatures.authenticate(req),
  claimOperation
});
const agentRunApi = createAgentRunApi({
  service: agentRunService,
  authenticateDevice: req => systemFeatures.authenticate(req),
  claimOperation
});
const automationApi = createAutomationApi({
  readProjectRegistry,
  getProjectById,
  normalizeExistingProjectPath,
  openCode,
  codex,
  json,
  readJson,
  operationId,
  claimOperation,
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  trustedProxies: DEVMOTER_TRUSTED_PROXIES
});

function codexThreadIdFromEvent(params = {}) {
  return String(
    params?.threadId ||
    params?.turn?.threadId ||
    params?.thread?.id ||
    params?.item?.threadId ||
    ""
  ).slice(0, 200);
}

function notifyAgentState(payload) {
  void systemFeatures.notifyAgentState(payload).catch(error => {
    console.error("Push notification dispatch failed", redactLog(errorMessage(error)));
  });
}

codex.on("notification", event => {
  const sessionId = codexThreadIdFromEvent(event.params);
  if (sessionId) {
    const method = String(event?.method || "");
    const type =
      method === "turn/completed" ? "completion" :
      /fail|error/i.test(method) ? "failure" :
      /agentMessage/i.test(method) ? "assistant" :
      "event";
    void workspaceControl.events.append(sessionId, {
      type,
      backend: "codex",
      payload: { method, params: event?.params ?? null }
    }).catch(error => {
      console.error("Workspace event append failed", redactLog(errorMessage(error)));
    });
  }

  if (event?.method === "turn/completed") {
    if (sessionId) uploadRegistry.releaseSessionLeases(`codex:${sessionId}`);
    notifyAgentState({
      backend: "codex",
      sessionId,
      state: "completed"
    });
  } else if (sessionId && /^turn\/.*(?:failed|error|aborted|interrupted)$/i.test(String(event?.method || ""))) {
    uploadRegistry.releaseSessionLeases(`codex:${sessionId}`);
  }

  const method = String(event?.method || "");
  if (/^item\/.+\/(?:completed|failed)$/i.test(method)) {
    void userAutomation?.emitHook("after-tool", {
      backend: "codex",
      sessionId,
      method,
      itemId: event?.params?.item?.id ?? event?.params?.itemId ?? null
    }).catch(error => {
      console.error("after-tool hook failed", redactLog(errorMessage(error)));
    });
  }
});

codex.on("offline", () => {
  uploadRegistry.releaseSessionLeasesByPrefix("codex:");
});

codex.on("server-request", request => {
  const method = String(request?.method || "");
  const sessionId = codexThreadIdFromEvent(request?.params || {});
  if (!sessionId) return;

  const type =
    method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval"
      ? "approval"
      : /question|user.?input|request.?input/i.test(method)
        ? "question"
        : "event";
  void workspaceControl.events.append(sessionId, {
    type,
    backend: "codex",
    payload: {
      id: request?.id ?? null,
      method,
      params: request?.params ?? null,
      ...(request?.rejected ? { rejected: true } : {})
    }
  }).catch(error => {
    console.error("Workspace request event append failed", redactLog(errorMessage(error)));
  });

  if (request?.rejected) return;

  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    notifyAgentState({ backend: "codex", sessionId, state: "waiting_for_approval" });
  } else if (/question|user.?input|request.?input/i.test(method)) {
    notifyAgentState({ backend: "codex", sessionId, state: "waiting_for_input" });
  }
});


const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json"
};

function redactText(value) {
  return redactSecretsInText(value, REDACTED_SECRETS);
}

function redactLog(value) {
  return redactLogText(value, REDACTED_SECRETS);
}

function redactJsonSecrets(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactJsonSecrets);
  if (value && typeof value === "object") {
    const redacted = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      redacted[redactText(key)] = redactJsonSecrets(entry);
    }
    return redacted;
  }
  return value;
}

function stringifyRedactedJson(body) {
  return JSON.stringify(redactJsonSecrets(body));
}

function endIfResponseStarted(res) {
  if (!res.headersSent && !res.writableEnded && !res.destroyed) return false;
  if (!res.writableEnded && !res.destroyed) res.end();
  return true;
}

function json(res, status, body) {
  if (endIfResponseStarted(res)) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(stringifyRedactedJson(body));
}

function jsonWithCookie(res, status, body, cookie) {
  if (endIfResponseStarted(res)) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "set-cookie": cookie
  });
  res.end(stringifyRedactedJson(body));
}

async function featureJson(res, task, successStatus = 200) {
  try {
    json(res, successStatus, await task());
  } catch (error) {
    json(res, Number(error?.status || 400), {
      error: errorMessage(error)
    });
  }
}

function operationId(req) {
  return normalizeOperationId(req.headers["x-pocket-operation-id"]);
}

function claimOperation(req, res, scope) {
  const id = operationId(req);
  if (id === null) {
    json(res, 400, { error: "Operation ID must be 160 characters or fewer" });
    return false;
  }
  if (!id) return true;

  if (!operationRegistry.claim(scope, id)) {
    json(res, 409, {
      error: "Duplicate operation suppressed; previous outcome is unknown",
      duplicate: true,
      outcome: "unknown",
      operationId: id
    });
    return false;
  }

  return true;
}

function openCodeHeaders(extra = {}) {
  const headers = {
    "x-opencode-directory": OPENCODE_DIRECTORY,
    ...extra
  };
  if (OPENCODE_PASSWORD) {
    const token = Buffer.from(`${OPENCODE_USERNAME}:${OPENCODE_PASSWORD}`).toString("base64");
    headers.authorization = `Basic ${token}`;
  }
  return headers;
}

async function openCodeHeadersForRequest(req, extra = {}, policyPath = "") {
  const projectId = String(req.headers["x-pocket-project-id"] || "").trim();
  let directory = OPENCODE_DIRECTORY;
  const isExistingSession = Boolean(sessionIdFromOpenCodePath(policyPath));
  if (projectId && !isExistingSession) directory = (await getProjectById(projectId)).path;
  return openCodeHeaders({ "x-opencode-directory": directory, ...extra });
}

async function readRaw(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function readJson(req, limit = 1024 * 1024) {
  const raw = await readRaw(req, limit);
  if (raw.length === 0) return {};
  return JSON.parse(raw.toString("utf8"));
}

async function readProjectRegistry() {
  await mkdir(PROJECT_CONFIG_DIR, { recursive: true, mode: 0o700 });

  try {
    const parsed = JSON.parse(await readFile(PROJECTS_FILE, "utf8"));
    if (Array.isArray(parsed?.projects)) return parsed.projects;
  } catch {
    // Bootstrap the registry below.
  }

  // Seed from the configured workspace; DevMoter's own install dir only when none is set.
  const configured = [process.env.CODEX_CWD, process.env.OPENCODE_DIRECTORY].filter(Boolean);
  const candidates = (configured.length ? configured : [process.cwd()])
    .filter(Boolean)
    .map(value => resolve(String(value)))
    .filter(value => value !== resolve(HOME_DIR));

  const projects = [];
  for (const candidate of [...new Set(candidates)]) {
    try {
      const actual = await normalizeExistingProjectPath(candidate);
      if (projects.some(project => project.path === actual)) continue;
      projects.push({
        id: randomUUID(),
        name: basename(actual) || actual,
        path: actual,
        addedAt: Date.now()
      });
    } catch {
      // Skip paths a project could not be registered at.
    }
  }

  await writeProjectRegistry(projects);
  return projects;
}

async function writeProjectRegistry(projects) {
  await mkdir(PROJECT_CONFIG_DIR, { recursive: true, mode: 0o700 });
  // Write then rename, so a concurrent reader never sees a half-written registry.
  const temporary = `${PROJECTS_FILE}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(
    temporary,
    JSON.stringify({ version: 1, projects }, null, 2),
    { mode: 0o600 }
  );
  await rename(temporary, PROJECTS_FILE);
}

async function normalizeExistingProjectPath(input) {
  if (!input) throw new Error("Project path is required");
  const candidate = resolve(String(input).replace(/^~(?=\/|$)/, HOME_DIR));
  const actual = await realpath(candidate);
  const info = await stat(actual);
  if (!info.isDirectory()) throw new Error("Project path is not a directory");
  if (!isInsideHome(HOME_DIR, actual)) throw new Error("Projects must be inside your home directory");
  if (actual === await realpath(HOME_DIR)) {
    throw new Error("Choose a project folder, not your whole home directory");
  }
  return actual;
}

async function getProjectById(id) {
  const projects = await readProjectRegistry();
  const project = projects.find(item => item.id === id);
  if (!project) throw new Error("Project not found");

  const actual = await normalizeExistingProjectPath(project.path);
  return { ...project, path: actual };
}

async function resolveProjectMarkdownPath(project, relativePath, { mustExist = false } = {}) {
  const safeRelative = assertSafeMarkdownRelativePath(relativePath);
  const root = await realpath(project.path);
  const target = resolve(root, safeRelative);
  const rel = relative(root, target);

  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("File must stay inside the project");
  }

  const parent = dirname(target);
  const actualParent = await realpath(parent);
  const parentRel = relative(root, actualParent);
  if (parentRel.startsWith("..") || isAbsolute(parentRel)) {
    throw new Error("File parent escapes the project");
  }

  let currentDir = root;
  const parentParts = relative(root, parent).split(sep).filter(Boolean);
  for (const part of parentParts) {
    currentDir = join(currentDir, part);
    const dirInfo = await lstat(currentDir);
    if (dirInfo.isSymbolicLink()) {
      throw new Error("Symlinked Markdown directories are not allowed");
    }
    if (!dirInfo.isDirectory()) {
      throw new Error("File parent must be a directory");
    }
  }

  let readTarget = join(actualParent, basename(target));
  if (mustExist) {
    const actualTarget = await realpath(target);
    const targetRel = relative(root, actualTarget);
    if (targetRel.startsWith("..") || isAbsolute(targetRel)) {
      throw new Error("File escapes the project");
    }
    if (extname(actualTarget).toLowerCase() !== ".md") throw new Error("Markdown read target must also be .md");
    readTarget = actualTarget;
  } else {
    let existingInfo = null;
    try {
      existingInfo = await lstat(readTarget);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (existingInfo) {
      if (existingInfo.isSymbolicLink()) {
        throw new Error("Symlinked Markdown files are not allowed");
      }
      if (!existingInfo.isFile()) {
        throw new Error("Markdown write requires a regular file");
      }
    }
  }

  return { root, target: readTarget, relativePath: safeRelative };
}

async function scanMarkdownFiles(project) {
  const root = await realpath(project.path);
  const ignored = new Set([".git", "node_modules", "dist", "build", ".next", ".venv"]);
  const results = [];

  async function walk(current, prefix, depth) {
    if (depth > 3 || results.length >= PROJECT_SCAN_LIMIT) return;

    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= PROJECT_SCAN_LIMIT) break;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (ignored.has(entry.name)) continue;
        await walk(join(current, entry.name), join(prefix, entry.name), depth + 1);
        continue;
      }
      if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".md") continue;

      const relativePath = join(prefix, entry.name).split(sep).join("/");
      const full = join(current, entry.name);
      let info = null;
      try {
        info = await stat(full);
      } catch {
        // Keep the file listed even if metadata fails.
      }

      results.push({
        path: relativePath,
        name: entry.name,
        size: info?.size ?? null,
        updatedAt: info?.mtimeMs ?? null,
        kind:
          entry.name.toUpperCase() === "AGENTS.MD" ? "agents" :
          entry.name.toUpperCase() === "HANDOFF.MD" ? "handoff" :
          entry.name.toUpperCase() === "README.MD" ? "readme" :
          "markdown"
      });
    }
  }

  await walk(root, "", 0);

  const priority = { agents: 0, handoff: 1, readme: 2, markdown: 3 };
  return results.sort((a, b) =>
    priority[a.kind] - priority[b.kind] || a.path.localeCompare(b.path)
  );
}

async function projectsList(res) {
  try {
    const projects = await readProjectRegistry();
    const sanitized = [];

    for (const project of projects) {
      try {
        const actual = await normalizeExistingProjectPath(project.path);
        sanitized.push({ ...project, path: actual, available: true });
      } catch {
        sanitized.push({ ...project, available: false });
      }
    }

    json(res, 200, { projects: sanitized });
  } catch (error) {
    json(res, 500, { error: errorMessage(error) });
  }
}

async function projectsCreateOrAdd(req, res) {
  try {
    const payload = await readJson(req);
    const action = payload?.action === "create" ? "create" : "add";
    const projects = await readProjectRegistry();

    let projectPath;
    if (action === "create") {
      projectPath = normalizeNewProjectPath(payload?.path, HOME_DIR);
      await mkdir(projectPath, { recursive: false, mode: 0o700 });
      projectPath = await normalizeExistingProjectPath(projectPath);
    } else {
      projectPath = await normalizeExistingProjectPath(payload?.path);
    }

    const existing = projects.find(project => resolve(project.path) === projectPath);
    if (existing) {
      json(res, 200, { project: existing, existed: true });
      return;
    }

    const project = {
      id: randomUUID(),
      name: String(payload?.name || basename(projectPath) || projectPath).slice(0, 120),
      path: projectPath,
      addedAt: Date.now()
    };

    projects.unshift(project);
    await writeProjectRegistry(projects);
    for (const follow of openCodeEventFollowers) follow(project.path);
    json(res, 201, { project, existed: false });
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
}

async function projectRemove(id, res) {
  try {
    const projects = await readProjectRegistry();
    const next = projects.filter(project => project.id !== id);
    if (next.length === projects.length) {
      json(res, 404, { error: "Project not found" });
      return;
    }
    await writeProjectRegistry(next);
    json(res, 200, { ok: true });
  } catch (error) {
    json(res, 500, { error: errorMessage(error) });
  }
}

async function projectDocs(id, res) {
  try {
    const project = await getProjectById(id);
    const files = await scanMarkdownFiles(project);
    json(res, 200, { project, files });
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
}

async function readProjectMarkdown(project, path) {
  const resolved = await resolveProjectMarkdownPath(project, path, { mustExist: true });
  const handle = await open(resolved.target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Markdown read requires a regular file");
    if (info.size > PROJECT_FILE_LIMIT) throw new Error("Markdown file is larger than 1MB");
    const buffer = Buffer.alloc(PROJECT_FILE_LIMIT + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > PROJECT_FILE_LIMIT) throw new Error("Markdown file is larger than 1MB");
    return {
      projectId: project.id,
      path: resolved.relativePath,
      content: buffer.subarray(0, size).toString("utf8"),
      size,
      updatedAt: info.mtimeMs
    };
  } finally { await handle.close(); }
}

async function projectReadFile(id, path, res) {
  try {
    json(res, 200, await readProjectMarkdown(await getProjectById(id), path));
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
}

async function projectWriteFile(id, req, res) {
  try {
    const payload = await readJson(req, PROJECT_FILE_LIMIT + 64 * 1024);
    const project = await getProjectById(id);
    const resolved = await resolveProjectMarkdownPath(project, payload?.path);
    const content = String(payload?.content ?? "");

    if (Buffer.byteLength(content, "utf8") > PROJECT_FILE_LIMIT) {
      throw new Error("Markdown file is larger than 1MB");
    }

    const info = await writeFileNoFollow(resolved.target, content);
    json(res, 200, {
      ok: true,
      path: resolved.relativePath,
      size: info.size,
      updatedAt: info.mtimeMs
    });
  } catch (error) {
    json(res, error?.code === "ENOTSUP" ? 501 : 400, { error: errorMessage(error) });
  }
}


async function projectGitStatus(id, res) {
  try {
    const project = await getProjectById(id);
    json(res, 200, await getGitStatus(project.path));
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
}

async function projectGitFiles(id, url, res) {
  try {
    const project = await getProjectById(id);
    const limit = Number(url.searchParams.get("limit") || 100);
    const offset = Number(url.searchParams.get("offset") || 0);
    json(res, 200, await listChangedFiles(project.path, { limit, offset }));
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
}

async function projectGitDiff(id, url, res) {
  try {
    const project = await getProjectById(id);
    const path = url.searchParams.get("path");
    const scope = url.searchParams.get("scope") === "staged" ? "staged" : "all";
    if (!path) throw new Error("Git diff path is required");
    json(res, 200, await getFileDiff(project.path, path, { scope }));
  } catch (error) {
    json(res, 400, { error: errorMessage(error) });
  }
}

async function githubProjectsApi() {
  return { read: readProjectRegistry, write: writeProjectRegistry };
}

async function githubOpen(req, res) {
  const payload = await readJson(req);
  const owner = String(payload?.owner || "");
  const repo = String(payload?.repo || "");
  const branch = String(payload?.branch || "");
  const result = await openGithubRepo(HOME_DIR, await githubProjectsApi(), owner, repo, branch);
  if (result?.path) for (const follow of openCodeEventFollowers) follow(result.path);
  json(res, 200, result);
}

async function githubFetch(req, res) {
  const payload = await readJson(req);
  json(res, 200, await fetchGithubRepo(HOME_DIR, payload?.owner, payload?.repo));
}

function controlStatus(value) {
  const raw =
    typeof value === "string"
      ? value
      : String(value?.type || value?.status || value?.state || "");
  const text = raw.toLowerCase();
  if (/wait|approval|question|input/.test(text)) return "waiting";
  if (/run|work|progress|active|start/.test(text)) return "running";
  if (/fail|error/.test(text)) return "failed";
  if (/interrupt|cancel|abort|stop/.test(text)) return "interrupted";
  if (/complete|success|done|finish/.test(text)) return "done";
  if (/idle|ready/.test(text)) return "idle";
  return "unknown";
}

function controlTokens(value) {
  if (!value || typeof value !== "object") return 0;
  for (const key of ["totalTokens", "total_tokens", "total"]) {
    const number = Number(value[key]);
    if (Number.isFinite(number) && number >= 0) return number;
  }

  const direct = [
    "inputTokens", "input_tokens", "input",
    "outputTokens", "output_tokens", "output",
    "reasoningTokens", "reasoning_tokens", "reasoning"
  ]
    .map(key => Number(value[key]))
    .filter(Number.isFinite);

  if (direct.length) return direct.reduce((sum, number) => sum + number, 0);

  let best = 0;
  for (const child of Object.values(value)) {
    best = Math.max(best, controlTokens(child));
  }
  return best;
}

async function inspectControlSession(backend, sessionId, { wake = false } = {}) {
  if (backend === "codex") {
    const payload = await codex.request("thread/read", {
      threadId: sessionId,
      includeTurns: true
    });
    const turns = payload?.thread?.turns ?? [];
    const latest = turns.at(-1);
    let status = controlStatus(payload?.thread?.status);
    if (status === "unknown") status = controlStatus(latest?.status);

    const activeTurn = [...turns]
      .reverse()
      .find(turn => ["running", "waiting"].includes(controlStatus(turn?.status)));

    return {
      active: ["running", "waiting"].includes(status) || Boolean(activeTurn),
      status,
      turns: turns.length,
      tokens: controlTokens(payload?.thread?.usage ?? payload?.thread),
      activeTurnId: activeTurn?.id ?? null
    };
  }

  if (openCodeManager.isSleeping() && !wake) {
    return {
      active: false,
      status: "idle",
      turns: 0,
      tokens: 0,
      activeTurnId: null
    };
  }

  if (wake) openCodeManager.beginRequest();
  try {
    if (wake) await openCodeManager.ensureRunning();
    const [active, context, metadata] = await Promise.all([
      openCode.active().catch(() => ({})),
      openCode.context(sessionId).catch(() => []),
      openCode.session(sessionId).catch(() => ({}))
    ]);
    const turns = context.filter(item => item?.type === "user").length;

    return {
      active: Boolean(active?.[sessionId]),
      status: active?.[sessionId] ? "running" : "idle",
      turns,
      tokens: Math.max(controlTokens(metadata), controlTokens(context)),
      activeTurnId: null
    };
  } finally {
    if (wake) openCodeManager.endRequest();
  }
}

async function dispatchControlQueued(backend, sessionId, text) {
  assertExternalBackendExecutionAllowed(backend);
  if (backend === "codex") {
    await codex.request("turn/start", {
      threadId: sessionId,
      input: [{ type: "text", text }],
      clientUserMessageId: randomUUID()
    });
    return;
  }

  await promptOpenCodeInSessionMode(sessionId, text);
}

async function interruptControlSession(backend, sessionId, snapshot = {}) {
  if (backend === "codex") {
    let turnId = snapshot.activeTurnId;
    if (!turnId) {
      turnId = (await inspectControlSession(backend, sessionId)).activeTurnId;
    }
    if (!turnId) throw new Error("No active Codex turn");
    await codex.request("turn/interrupt", {
      threadId: sessionId,
      turnId
    });
    return;
  }

  if (openCodeManager.isSleeping()) return;
  await openCode.interrupt(sessionId);
}

const sessionControl = createSessionControl({
  homeDir: HOME_DIR,
  inspectSession: inspectControlSession,
  dispatchQueued: dispatchControlQueued,
  interruptSession: interruptControlSession
});

const sessionControlTimer = setInterval(() => {
  sessionControl
    .reconcile()
    .catch(error => console.error("Session control reconcile failed", redactLog(errorMessage(error))));
}, 2500);
sessionControlTimer.unref?.();

const openCodeNotificationStates = new Map();
let openCodeNotificationPollInFlight = false;
async function pollOpenCodeNotificationStates() {
  if (openCodeNotificationPollInFlight) return;
  if (openCodeManager.isSleeping()) return;
  openCodeNotificationPollInFlight = true;
  try {
    const [sessionsRaw, active] = await Promise.all([
      fetchOpenCodeJson("/api/session?limit=40&order=desc"),
      openCode.active()
    ]);
    const sessions = Array.isArray(sessionsRaw)
      ? sessionsRaw
      : Array.isArray(sessionsRaw?.data) ? sessionsRaw.data : [];
    const seen = new Set();

    for (const session of sessions.slice(0, 40)) {
      const sessionId = String(session?.id || "");
      if (!sessionId) continue;
      seen.add(sessionId);
      const prior = openCodeNotificationStates.get(sessionId);
      let state = active?.[sessionId] ? "running" : "idle";

      if (active?.[sessionId] || prior === "running" || prior === "waiting_for_approval" || prior === "waiting_for_input") {
        const { permissions, questions } = await openCode.pendingRequests(sessionId)
          .catch(() => ({ permissions: [], questions: [] }));
        if (permissions.length) state = "waiting_for_approval";
        else if (questions.length) state = "waiting_for_input";
      }

      if (prior !== undefined) {
        if (state !== prior) {
          void workspaceControl.events.append(sessionId, {
            type:
              prior === "running" && state === "idle" ? "completion" :
              state === "waiting_for_approval" ? "approval" :
              state === "waiting_for_input" ? "question" :
              "state",
            backend: "opencode",
            payload: { previous: prior, state }
          }).catch(() => {});
        }
        if ((state === "waiting_for_approval" || state === "waiting_for_input") && state !== prior) {
          notifyAgentState({ backend: "opencode", sessionId, state });
        } else if (prior === "running" && state === "idle") {
          notifyAgentState({ backend: "opencode", sessionId, state: "completed" });
        }
      }
      openCodeNotificationStates.set(sessionId, state);
    }

    for (const key of openCodeNotificationStates.keys()) {
      if (!seen.has(key) && openCodeNotificationStates.size > 80) openCodeNotificationStates.delete(key);
    }
  } catch {
    // OpenCode can be offline during startup/reconnect. A later poll will rehydrate without notifying.
  } finally {
    openCodeNotificationPollInFlight = false;
  }
}
const openCodeNotificationTimer = setInterval(() => void pollOpenCodeNotificationStates(), 2500);
openCodeNotificationTimer.unref?.();
void pollOpenCodeNotificationStates();

async function probeOpenCodeHealth() {
  try {
    const payload = await fetchOpenCodeJson("/api/location", {
      signal: AbortSignal.timeout(2500)
    });

    const location = payload?.location ?? payload;
    const directory = location?.directory ?? null;

    if (!directory) {
      throw new Error("OpenCode /api/location returned no directory");
    }

    const api = await openCode.info().catch(() => null);
    return {
      online: true,
      status: 200,
      directory,
      project: location?.project ?? null,
      version: api?.version ?? null,
      apiVersion: api?.generation ?? null
    };
  } catch (error) {
    openCode.invalidate();
    return {
      online: false,
      status: error?.status ?? null,
      error: errorMessage(error)
    };
  }
}

async function opencodeHealth() {
  return openCodeManager.health();
}

let openCodeProviderCache = { at: 0, payload: null, flight: null };

function invalidateOpenCodeProviderCatalog() {
  openCodeProviderCache = { at: 0, payload: null, flight: null };
}

async function loadOpenCodeProviderCatalog(refresh) {
  const fresh = openCodeProviderCache.payload && Date.now() - openCodeProviderCache.at < PROVIDER_CATALOG_TTL_MS;
  if (!refresh && fresh) return openCodeProviderCache.payload;
  if (!refresh && openCodeProviderCache.flight) return openCodeProviderCache.flight;

  const flight = (async () => {
    const inputs = await openCode.catalogInputs();
    const payload = buildOpenCodeProviderCatalog({ ...inputs, directory: OPENCODE_DIRECTORY });
    openCodeProviderCache = { at: Date.now(), payload, flight: null };
    return payload;
  })();

  openCodeProviderCache.flight = flight;
  try {
    return await flight;
  } catch (error) {
    if (openCodeProviderCache.flight === flight) openCodeProviderCache.flight = null;
    throw error;
  }
}

const openCodeFreeOnly = createOpenCodeFreeOnlyGuard({
  enabled: parseFreeOnlyEnv(process.env),
  loadCatalog: () => loadOpenCodeProviderCatalog(false),
  invalidateCatalog: invalidateOpenCodeProviderCatalog,
  resolveSession: sessionId => openCode.session(sessionId, { signal: AbortSignal.timeout(2500) })
});

async function opencodeProviders(refresh, res) {
  openCodeManager.beginRequest();
  try {
    await openCodeManager.ensureRunning();
    const payload = await loadOpenCodeProviderCatalog(refresh);
    json(res, 200, { ...payload, freeOnly: openCodeFreeOnly.isEnabled() });
  } catch (error) {
    json(res, 502, {
      error: "OpenCode provider discovery failed",
      detail: errorMessage(error),
      directory: OPENCODE_DIRECTORY
    });
  } finally {
    openCodeManager.endRequest();
  }
}

function taskTimeoutMs(context = {}) {
  const defaultMs = 30 * 60 * 1000;
  if (!context.deadline) return defaultMs;
  return Math.max(1000, Math.min(defaultMs, Number(context.deadline) - Date.now()));
}

function taskModel(model) {
  const value = String(model || "").trim();
  if (!value.includes("/")) return null;
  const [providerID, ...rest] = value.split("/");
  const modelID = rest.join("/");
  return providerID && modelID ? { providerID, modelID } : null;
}

function waitForCodexTurn(threadId, turnId, context = {}) {
  const timeoutMs = taskTimeoutMs(context);
  return new Promise((resolve, reject) => {
    let settled = false;
    let assistantText = "";

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      codex.off("notification", onNotification);
      codex.off("offline", onOffline);
      if (error) reject(error);
      else resolve(result);
    };

    const onOffline = event => finish(new Error(event?.error || "Codex went offline"));
    const onNotification = event => {
      const method = event?.method;
      const params = event?.params ?? {};
      const eventThreadId = params?.threadId ?? params?.thread?.id;
      const eventTurnId = params?.turn?.id ?? params?.turnId;
      if (eventThreadId && String(eventThreadId) !== String(threadId)) return;
      if (eventTurnId && String(eventTurnId) !== String(turnId)) return;

      if (method === "item/agentMessage/delta" && typeof params?.delta === "string") {
        assistantText += params.delta;
        if (assistantText.length > 12000) assistantText = assistantText.slice(-12000);
        return;
      }
      if (method !== "turn/completed") return;

      const status = String(params?.turn?.status || "completed").toLowerCase();
      if (status === "failed") {
        finish(new Error(params?.turn?.error?.message || params?.error?.message || "Codex turn failed"));
        return;
      }
      if (["cancelled", "canceled", "interrupted", "aborted"].includes(status)) {
        finish(new Error("Codex turn was interrupted"));
        return;
      }

      finish(null, {
        complete: assistantText.includes("[DEVMOTER_AUTOPILOT_DONE]"),
        summary: assistantText.trim().slice(-4000) || ("Codex turn " + turnId + " finished with status " + status + "."),
        cost: Number.isFinite(Number(params?.turn?.cost)) ? Number(params.turn.cost) : null
      });
    };

    const timer = setTimeout(
      () => finish(new Error("Agent task timed out at its configured boundary")),
      timeoutMs
    );
    timer.unref?.();
    codex.on("notification", onNotification);
    codex.on("offline", onOffline);
  });
}

async function executeControlTask(definition, context = {}) {
  const hookPayload = {
    projectId: String(definition?.projectId || ""),
    backend: String(definition?.backend || "codex"),
    kind: String(context?.kind || "task"),
    runId: String(context?.runId || "")
  };
  await userAutomation?.emitHook("before-run", hookPayload);
  try {
    return await executeControlTaskCore(definition, context);
  } finally {
    void userAutomation?.emitHook("after-run", hookPayload).catch(error => {
      console.error("after-run hook failed", redactLog(errorMessage(error)));
    });
  }
}

async function executeControlTaskCore(definition, context = {}) {
  if (definition?.approvalPolicy !== undefined && definition.approvalPolicy !== "normal") {
    throw new Error("Unsupported control-plane approval policy");
  }
  const project = definition?.projectId ? await getProjectById(definition.projectId) : null;
  const task = String(definition?.task || "").trim();
  if (!task) throw new Error("Task is required");
  const backend = definition?.backend === "opencode" ? "opencode" : "codex";
  assertExternalBackendExecutionAllowed(backend);

  if (definition?.backend === "opencode") {
    openCodeManager.beginRequest();
    try {
      await openCodeManager.ensureRunning();
      const directory = project?.path || OPENCODE_DIRECTORY;
      const headers = { "content-type": "application/json", "x-opencode-directory": directory };
      const saved = context?.backendContext?.backend === "opencode"
        && String(context.backendContext.projectId || "") === String(definition?.projectId || "")
        ? String(context.backendContext.sessionId || "")
        : "";

      let sessionId = saved;
      if (!sessionId) {
        const body = {};
        if (definition?.agent) body.agent = String(definition.agent);
        const model = taskModel(definition?.model);
        if (model) body.model = { id: model.modelID, providerID: model.providerID };
        await openCodeFreeOnly.assertRequestAllowed({ body, routeKind: "session_create" });
        const session = await openCode.createSession(body, {
          headers,
          signal: AbortSignal.timeout(Math.min(10000, taskTimeoutMs(context)))
        });
        sessionId = String(session?.id || "");
        if (!sessionId) throw new Error("OpenCode did not return a session id");
      }

      const backendContext = {
        backend: "opencode",
        projectId: String(definition?.projectId || ""),
        sessionId
      };
      context.setBackendContext?.(backendContext);

      const cancel = async () => {
        try {
          await openCode.interrupt(sessionId, { headers, signal: AbortSignal.timeout(5000) });
        } catch {
        }
      };
      context.setCancel?.(cancel);

      const signal = AbortSignal.timeout(taskTimeoutMs(context));
      await promptOpenCodeInSessionMode(sessionId, task, { headers, signal });
      await openCode.waitForIdle(sessionId, { headers, signal });
      const turnContext = await openCode.context(sessionId, { headers });
      const failure = lastTurnFailure(turnContext);
      if (failure) {
        throw new Error(failure.outcome === "interrupted"
          ? "OpenCode turn was interrupted before it finished"
          : failure.reason ? "OpenCode turn failed: " + failure.reason : "OpenCode turn failed");
      }
      const answer = lastAssistantText(turnContext);
      const promptSummary = answer.slice(-4000);
      return {
        complete: promptSummary.includes("[DEVMOTER_AUTOPILOT_DONE]"),
        summary: promptSummary || ("OpenCode session " + sessionId + " completed the requested turn."),
        cost: null,
        cancel,
        context: backendContext
      };
    } finally {
      openCodeManager.endRequest();
    }
  }

  const saved = context?.backendContext?.backend === "codex"
    && String(context.backendContext.projectId || "") === String(definition?.projectId || "")
    ? String(context.backendContext.threadId || "")
    : "";
  let threadId = saved;
  if (!threadId) {
    const threadParams = {};
    if (project?.path) threadParams.cwd = project.path;
    if (definition?.model) threadParams.model = String(definition.model);
    const threadResult = await codex.request("thread/start", threadParams, { timeoutMs: 10000 });
    threadId = String(threadResult?.thread?.id || "");
    if (!threadId) throw new Error("Codex did not return a thread id");
  }

  const backendContext = {
    backend: "codex",
    projectId: String(definition?.projectId || ""),
    threadId
  };
  context.setBackendContext?.(backendContext);

  const turnParams = {
    threadId,
    input: [{ type: "text", text: task }],
    clientUserMessageId: randomUUID()
  };
  if (definition?.model) turnParams.model = String(definition.model);
  const turnResult = await codex.request("turn/start", turnParams, { timeoutMs: 10000 });
  const turnId = String(turnResult?.turn?.id || "");
  if (!turnId) throw new Error("Codex did not return a turn id");

  const cancel = async () => {
    try {
      await codex.request("turn/interrupt", { threadId, turnId }, { timeoutMs: 5000 });
    } catch {
    }
  };
  context.setCancel?.(cancel);
  const result = await waitForCodexTurn(threadId, turnId, context);
  return { ...result, cancel, context: backendContext };
}

function basicOwner(req) {
  return req.basicAuthStatus === "ok";
}
async function stepUpRequired(req, session = null) {
  if (!PASSKEY_REQUIRED || ["passkey", "home-passkey"].includes(session?.assurance)) return false;
  return (await passkeys.load()).credentials.length > 0;
}
async function requireOwner(req, { requireSession = false } = {}) {
  const session = await externalAuth.session(req);
  if ((!basicOwner(req) || requireSession) && !session) throw Object.assign(new Error("Owner authentication is required"), { status: 401 });
  if (await stepUpRequired(req, session)) throw Object.assign(new Error("Confirm this sign-in with a Passkey"), { status: 401 });
  return session;
}
// WebAuthn rejects IP addresses as RP IDs, and a passkey bound to the public origin cannot be
// registered from another host, so only offer registration where it can finish.
function passkeyRegistrableHere(req, pk) {
  try {
    const rpHost = new URL(pk.origin).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const pageHost = new URL(`http://${req.headers.host}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return rpHost === pageHost && !isIP(rpHost);
  } catch { return false; }
}
function localRecoveryStatus(req) {
  const available = systemFeatures.isLocalBootstrapRequest(req);
  return available ? { available, username: DEVMOTER_AUTH_USERNAME } : { available };
}
async function authStatus(req) {
  const base = await externalAuth.status(req);
  const session = await externalAuth.session(req);
  const state = await externalAuth.load();
  const pk = await passkeys.status(req);
  const ownerAuthenticated = Boolean(session || basicOwner(req));
  const stepUp = ownerAuthenticated && await stepUpRequired(req, session);
  return { ...base, authenticated: ownerAuthenticated && !stepUp, ownerAuthenticated, stepUpRequired: stepUp,
    mode: PASSKEY_REQUIRED ? "passkey-step-up" : "normal",
    localRecovery: localRecoveryStatus(req),
    mobileQrLogin: MOBILE_QR_LOGIN,
    passkeySuggested: ownerAuthenticated && !stepUp && !pk.credentialCount && passkeyRegistrableHere(req, pk) && await externalAuth.signInCount() >= 2,
    providers: {
      passkey: { configured: pk.enabled, available: pk.enabled, linked: pk.enabled },
      github: { configured: Boolean(externalAuth.githubClientId), linked: Boolean(state.providers.github) },
      microsoft: { configured: oidcAuth.isConfigured("microsoft"), linked: Boolean(state.providers.microsoft) }
    } };
}
async function externalAuthRoute(req, res, url) {
  if (!url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/api/auth/passkey/")) return false;
  const callback = url.pathname.match(/^\/api\/auth\/(microsoft)\/callback$/);
  try {
    if (req.method === "GET" && callback) {
      const result = await oidcAuth.callback(req, callback[1], url);
      res.setHeader("set-cookie", result.clearCookie);
      const session = await externalAuth.acceptOidc(req, result);
      await auditSignInSuccess(req, callback[1], "external");
      res.writeHead(302, { "location": "/login.html?signin=success", "cache-control": "no-store", "set-cookie": [session.cookie, result.clearCookie] });
      res.end(); return true;
    }
    if (req.method === "GET" && url.pathname === "/api/auth/status") {
      json(res, 200, await authStatus(req)); return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/local/login") {
      if (!systemFeatures.isLocalBootstrapRequest(req)) throw Object.assign(new Error("Local recovery is only available on this PC"), { status: 403 });
      const payload = await readJson(req, 64 * 1024);
      const decision = await basicAuthGuard.verify(
        req,
        String(payload?.username ?? ""),
        String(payload?.password ?? "")
      );
      if (decision.status === "locked") {
        auditSignIn(req, "local", "locked");
        res.writeHead(429, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "retry-after": String(decision.retryAfterSec)
        });
        res.end(JSON.stringify({ error: "Too many authentication attempts. Try again later." }));
        return true;
      }
      if (decision.status !== "ok") {
        auditSignIn(req, "local", "failure");
        throw Object.assign(new Error("Invalid recovery username or password"), { status: 401 });
      }
      const result = await externalAuth.localLogin(req, payload, AUTH_CONFIG);
      await auditSignInSuccess(req, "local", "password");
      jsonWithCookie(res, 200, { ok: true, identity: result.identity }, result.cookie); return true;
    }
    if (req.method === "GET" && url.pathname === "/api/auth/account") {
      const session = await requireOwner(req);
      const state = await externalAuth.load();
      const ownerId = session?.ownerId || await externalAuth.identities.ensureOwner();
      const pk = await passkeys.status(req);
      const status = await authStatus(req);
      json(res, 200, { ownerId, providers: Object.fromEntries(["github", "microsoft"].map(provider => [provider, { ...status.providers[provider], identity: state.providers[provider] }])),
        passkey: { available: pk.enabled, credentialCount: pk.credentialCount }, localRecovery: true,
        sessions: await externalAuth.sessions.list({ ownerId, currentToken: externalAuth.token(req) }),
        signInHistory: await authAudit.history() }); return true;
    }
    const start = url.pathname.match(/^\/api\/auth\/(github|microsoft)\/start$/);
    if (req.method === "POST" && start) {
      const payload = await readJson(req, 64 * 1024);
      const provider = start[1];
      // Legacy GitHub bootstrap credentials remain supported, but authenticated
      // login never implicitly turns into a provider-link operation.
      let bootstrapAuthorized = false;
      if (provider === "github" && payload?.username != null && payload?.password != null) {
        if (!systemFeatures.isLocalBootstrapRequest(req)) throw Object.assign(new Error("Local recovery is only available on this PC"), { status: 403 });
        const bootstrap = await basicAuthGuard.verify(req, String(payload.username), String(payload.password));
        bootstrapAuthorized = bootstrap.status === "ok";
        if (bootstrap.status === "locked") {
          res.writeHead(429, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": String(bootstrap.retryAfterSec) });
          res.end(JSON.stringify({ error: "Too many authentication attempts. Try again later." }));
          return true;
        }
      }
      const intent = payload?.intent || (bootstrapAuthorized ? "link" : "login");
      if (!["login", "link"].includes(intent)) throw Object.assign(new Error("Invalid sign-in request"), { status: 400 });
      let ownerSession = null;
      if (intent === "link") {
        if (!bootstrapAuthorized) ownerSession = await requireOwner(req, { requireSession: provider !== "github" });
        else if (await stepUpRequired(req, await externalAuth.session(req))) throw Object.assign(new Error("Confirm this sign-in with a Passkey"), { status: 401 });
      }
      if (provider === "github") {
        const result = await externalAuth.startGithub(req, { bootstrapAuthorized: bootstrapAuthorized || (intent === "link" && basicOwner(req)), intent, ownerSession });
        const { flowCookie, ...publicFlow } = result;
        jsonWithCookie(res, 200, publicFlow, flowCookie); return true;
      }
      const state = await externalAuth.load();
      if (intent === "login" && !state.providers[provider]) throw Object.assign(new Error("Connect this sign-in method from Account settings first"), { status: 403 });
      const result = await oidcAuth.start(req, provider, { intent, ownerSession });
      jsonWithCookie(res, 200, { authorizationUrl: result.authorizationUrl }, result.setCookie); return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/github/poll") {
      const result = await externalAuth.pollGithub(req, (await readJson(req, 64 * 1024))?.flowId);
      if (result.status === "complete") await auditSignInSuccess(req, "github", "external");
      const { cookie: cookies, ...payload } = result;
      if (cookies) jsonWithCookie(res, 200, payload, cookies); else json(res, 200, payload);
      return true;
    }
    const disconnect = url.pathname.match(/^\/api\/auth\/providers\/(github|google|microsoft)\/disconnect$/);
    if (req.method === "POST" && disconnect) {
      const session = await requireOwner(req);
      const ownerId = session?.ownerId || await externalAuth.identities.ensureOwner();
      // The validated local recovery password always remains available, including
      // after removing the last external provider. It is never removable here.
      await externalAuth.identities.unbindProvider(disconnect[1], { ownerId });
      await externalAuth.sessions.revokeProvider(ownerId, disconnect[1]);
      if (session?.provider === disconnect[1]) res.setHeader("set-cookie", await externalAuth.logout(req));
      json(res, 200, { ok: true, reauthenticate: session?.provider === disconnect[1] }); return true;
    }
    const revoke = url.pathname.match(/^\/api\/auth\/sessions\/([a-f0-9-]{36})$/i);
    if (req.method === "DELETE" && revoke) {
      const session = await requireOwner(req);
      const ownerId = session?.ownerId || await externalAuth.identities.ensureOwner();
      const result = await externalAuth.sessions.revokeById(revoke[1], { ownerId, currentToken: externalAuth.token(req) });
      if (result && session?.id === revoke[1]) res.setHeader("set-cookie", [await externalAuth.logout(req), await passkeys.logout(req)]);
      json(res, 200, { ok: true, revoked: result }); return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/sessions/revoke-others") {
      const session = await requireOwner(req);
      const ownerId = session?.ownerId || await externalAuth.identities.ensureOwner();
      json(res, 200, { ok: true, revoked: await externalAuth.sessions.revokeOthers({ ownerId, currentToken: externalAuth.token(req) }) }); return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      const cookies = [await externalAuth.logout(req), await passkeys.logout(req)];
      jsonWithCookie(res, 200, { ok: true }, cookies); return true;
    }
    json(res, 404, { error: "Unknown authentication endpoint" });
  } catch (error) {
    if (callback) {
      if (error.clearCookie) res.setHeader("set-cookie", error.clearCookie);
      res.writeHead(302, { location: `/login.html?auth_error=${callback[1]}`, "cache-control": "no-store" }); res.end();
    } else {
      const status = Number(error.status || 400);
      json(res, status, { error: status >= 500 ? "Sign-in is temporarily unavailable on this host" : safeText(error.message, REDACTED_SECRETS, 500) });
    }
  }
  return true;
}

async function passkeyRoute(req, res, url) {
  if (!url.pathname.startsWith("/api/auth/passkey/")) return false;
  try {
    if (req.method === "GET" && url.pathname === "/api/auth/passkey/status") {
      json(res, 200, await passkeys.status(req));
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/passkey/register/options") {
      await requireOwner(req);
      json(res, 200, await passkeys.registrationOptions(req));
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/passkey/register/verify") {
      await requireOwner(req);
      const result = await passkeys.verifyRegistration(req, await readJson(req, 256 * 1024));
      res.setHeader("set-cookie", result.cookie);
      json(res, 200, { ok: true });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/passkey/login/options") {
      json(res, 200, await passkeys.loginOptions(req));
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/passkey/login/verify") {
      let result;
      try { result = await passkeys.verifyLogin(req, await readJson(req, 256 * 1024)); }
      catch (error) { auditSignIn(req, "passkey", "failure"); throw error; }
      auditSignIn(req, "passkey", "success");
      res.setHeader("set-cookie", result.cookie);
      json(res, 200, { ok: true });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/auth/passkey/logout") {
      res.setHeader("set-cookie", [await externalAuth.logout(req), await passkeys.logout(req)]);
      json(res, 200, { ok: true });
      return true;
    }
    json(res, 404, { error: "Unknown passkey endpoint" });
  } catch (error) {
    json(res, error?.status === 429 ? 429 : 400, { error: errorMessage(error) });
  }
  return true;
}

async function controlRoute(req, res, url) {
  if (!url.pathname.startsWith("/api/control/")) return false;
  try {
    const localAddress = resolveLocalAddress(req, {
      publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
      trustedProxies: DEVMOTER_TRUSTED_PROXIES
    });

    if (req.method === "GET" && url.pathname === "/api/control/hosts") {
      json(res, 200, { hosts: await controlPlane.listHosts(localAddress) });
      return true;
    }
    if (req.method === "GET" && url.pathname === "/api/control/hosts/status") {
      json(res, 200, {
        hosts: await controlPlane.listHostStatuses(localAddress, {
          force: url.searchParams.get("force") === "1"
        })
      });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/control/hosts") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      json(res, 201, { host: await controlPlane.addHost(await readJson(req)) });
      return true;
    }

    const hostMatch = url.pathname.match(/^\/api\/control\/hosts\/([^/]+)$/);
    if (req.method === "DELETE" && hostMatch) {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      await controlPlane.removeHost(decodeURIComponent(hostMatch[1]));
      json(res, 200, { ok: true });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/control/schedules") {
      json(res, 200, { schedules: await controlPlane.listSchedules() });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/control/schedules") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      json(res, 201, { schedule: await controlPlane.createSchedule(await readJson(req)) });
      return true;
    }

    if (req.method === "POST" && url.pathname === "/api/control/schedules/preview") {
      json(res, 200, { preview: await controlPlane.previewSchedule(await readJson(req)) });
      return true;
    }

    const scheduleMatch = url.pathname.match(/^\/api\/control\/schedules\/([^/]+)$/);
    if (scheduleMatch && req.method === "PATCH") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      const payload = await readJson(req);
      json(res, 200, {
        schedule: await controlPlane.setScheduleEnabled(
          decodeURIComponent(scheduleMatch[1]),
          payload?.enabled
        )
      });
      return true;
    }
    if (scheduleMatch && req.method === "DELETE") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      await controlPlane.deleteSchedule(decodeURIComponent(scheduleMatch[1]));
      json(res, 200, { ok: true });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/control/triggers") {
      json(res, 200, { triggers: await controlPlane.listTriggers() });
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/control/triggers") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      json(res, 201, await controlPlane.createTrigger(await readJson(req)));
      return true;
    }

    const triggerMatch = url.pathname.match(/^\/api\/control\/triggers\/([^/]+)$/);
    if (triggerMatch && req.method === "DELETE") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      await controlPlane.deleteTrigger(decodeURIComponent(triggerMatch[1]));
      json(res, 200, { ok: true });
      return true;
    }

    if (req.method === "GET" && url.pathname === "/api/control/runs") {
      json(res, 200, { runs: await controlPlane.listRuns({ result: url.searchParams.get("result") || "" }) });
      return true;
    }

    const runRetryMatch = url.pathname.match(/^\/api\/control\/runs\/([^/]+)\/retry$/);
    if (runRetryMatch && req.method === "POST") {
      const payload = await readJson(req);
      if (payload?.confirm !== true) {
        json(res, 409, { error: "Retry requires explicit confirmation", confirmationRequired: true });
        return true;
      }
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      json(res, 202, await controlPlane.retryRun(decodeURIComponent(runRetryMatch[1]), { confirm: true }));
      return true;
    }
    if (req.method === "POST" && url.pathname === "/api/control/autopilot") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      json(res, 202, { run: await controlPlane.startAutopilot(await readJson(req)) });
      return true;
    }

    const autopilotMatch = url.pathname.match(/^\/api\/control\/autopilot\/([^/]+)\/(pause|resume|cancel)$/);
    if (autopilotMatch && req.method === "POST") {
      if (!claimOperation(req, res, req.method + ":" + url.pathname)) return true;
      const id = decodeURIComponent(autopilotMatch[1]);
      const run = autopilotMatch[2] === "pause"
        ? await controlPlane.pauseAutopilot(id)
        : autopilotMatch[2] === "resume"
          ? await controlPlane.resumeAutopilot(id)
          : await controlPlane.cancelAutopilot(id);
      json(res, 200, { run });
      return true;
    }

    json(res, 404, { error: "Unknown control endpoint" });
  } catch (error) {
    const message = errorMessage(error);
    json(res, message === "Request body too large" ? 413 : 400, { error: message });
  }
  return true;
}

async function githubWebhookRoute(req, res) {
  const slot = takeWebhookSlot(webhookClientIp(req));
  if (!slot.ok) {
    res.setHeader("retry-after", String(slot.retryAfterSeconds));
    json(res, 429, { error: "Too many webhook requests" });
    return;
  }
  try {
    const raw = await readRaw(req, 64 * 1024);
    const event = String(req.headers["x-github-event"] || "").trim();
    const signature = String(req.headers["x-hub-signature-256"] || "").trim();
    if (!event || !signature) {
      json(res, 400, { error: "Missing GitHub webhook authentication headers" });
      return;
    }
    const payload = raw.length ? JSON.parse(raw.toString("utf8")) : {};
    const runIds = await controlPlane.dispatchEvent(
      "github.webhook",
      event,
      payload,
      { rawBody: raw, signature }
    );
    json(res, 202, { accepted: runIds.length });
  } catch (error) {
    const message = errorMessage(error);
    const status = Number(error?.status || (message === "Request body too large" ? 413 : 400));
    json(res, status, { error: "Webhook rejected" });
  }
}

function attachmentPrincipalForRequest(req) {
  return resolveAttachmentPrincipal(req, {
    ownerSession: req.devmoterOwnerSession,
    ssoSession: req.devmoterSsoSession,
    basicAuthenticated: req.basicAuthStatus === "ok",
    basicUsername: DEVMOTER_AUTH_USERNAME
  });
}

async function resolveUploadPath(id, principal) {
  return resolveAuthorizedUploadPath({
    id,
    uploadDir: UPLOAD_DIR,
    uploadRegistry,
    principal
  });
}

function extractOpenCodeUploadIds(text) {
  if (typeof text !== "string" || !text.includes("devmoter-upload:")) return [];
  const ids = [];
  for (const match of text.matchAll(/devmoter-upload:([0-9a-f-]{36})/gi)) {
    ids.push(match[1]);
  }
  return ids;
}

async function materializeOpenCodeUploadText(text, principal) {
  const ids = extractOpenCodeUploadIds(text);
  if (!ids.length) return text;
  uploadRegistry.validateTurnAttachments(ids);
  const resolved = new Map();
  for (const id of ids) {
    if (!resolved.has(id)) {
      resolved.set(id, await resolveUploadPath(id, principal));
    }
  }
  return text.replace(/devmoter-upload:([0-9a-f-]{36})/gi, (_match, id) => resolved.get(id));
}

function extractCodexUploadIds(method, params) {
  if ((method !== "turn/start" && method !== "turn/steer") || !Array.isArray(params?.input)) return [];
  const ids = [];
  for (const item of params.input) {
    if (item && typeof item === "object" && item.uploadId) {
      ids.push(String(item.uploadId));
    }
  }
  return ids;
}

async function materializeCodexUploadInputs(method, params, principal) {
  if ((method !== "turn/start" && method !== "turn/steer") || !Array.isArray(params?.input)) return params;
  const uploadIds = extractCodexUploadIds(method, params);
  if (uploadIds.length) {
    uploadRegistry.validateTurnAttachments(uploadIds);
  }
  const input = [];
  for (const item of params.input) {
    if (!item || typeof item !== "object") {
      input.push(item);
      continue;
    }

    if (item.uploadId) {
      const next = { ...item, path: await resolveUploadPath(item.uploadId, principal) };
      delete next.uploadId;
      input.push(next);
      continue;
    }

    if (
      (item.type === "localImage" || item.type === "mention") &&
      Object.prototype.hasOwnProperty.call(item, "path")
    ) {
      const error = new Error("Direct attachment paths are not accepted; upload the file first");
      error.status = 400;
      throw error;
    }
    input.push(item);
  }
  return { ...params, input };
}

const OPENCODE_ORIGIN = new URL(OPENCODE_URL).origin;
const OPENCODE_PROXY_PREFIX = "/api/opencode";
const OPENCODE_PROXY_BODY_TIMEOUT_MS = parsePositiveIntEnv(
  process.env.OPENCODE_PROXY_BODY_TIMEOUT_MS,
  OPENCODE_RELAY_DEFAULTS.bodyTimeoutMs,
  { min: 50, max: 300_000 }
);
const OPENCODE_PROXY_UPSTREAM_TIMEOUT_MS = parsePositiveIntEnv(
  process.env.OPENCODE_PROXY_UPSTREAM_TIMEOUT_MS,
  OPENCODE_RELAY_DEFAULTS.upstreamTimeoutMs,
  { min: 50, max: 300_000 }
);
const openCodeRelayLimiter = createConcurrencyLimiter({
  maxConcurrent: parsePositiveIntEnv(
    process.env.OPENCODE_PROXY_MAX_CONCURRENT,
    OPENCODE_RELAY_DEFAULTS.maxConcurrentRequests,
    { min: 1, max: 1024 }
  )
});
const openCodeSseLimiter = createConcurrencyLimiter({
  maxConcurrent: parsePositiveIntEnv(
    process.env.OPENCODE_SSE_MAX_CONCURRENT,
    OPENCODE_RELAY_DEFAULTS.maxConcurrentStreams,
    { min: 1, max: 1024 }
  )
});
// Allowlist: RFC 3986 path characters only (percent-escapes allowed, decoded below).
const OPENCODE_SAFE_PATH = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;
const OPENCODE_SAFE_QUERY = /^(\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/;
const OPENCODE_SCHEME_SEGMENT = /(^|\/)[a-z][a-z0-9+.-]*:/i;

// Query parameters the browser client may send through the OpenCode proxy,
// scoped to the single route that uses them (per-use allowlist). Derived
// from the src/opencode.ts api() call sites: the session list uses limit &
// order, /pocket/providers uses refresh. Routes absent from the table take
// no query parameters at all. Anything else is rejected (never silently
// stripped) so contract drift is visible to clients.
const OPENCODE_QUERY_VALIDATORS = {
  limit: value => /^[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= 200,
  order: value => value === "asc" || value === "desc",
  refresh: value => value === "0" || value === "1"
};
const OPENCODE_QUERY_ALLOWLIST_BY_ROUTE = new Map([
  ["GET /api/session", new Map([
    ["limit", OPENCODE_QUERY_VALIDATORS.limit],
    ["order", OPENCODE_QUERY_VALIDATORS.order]
  ])],
  ["GET /api/pocket/providers", new Map([
    ["refresh", OPENCODE_QUERY_VALIDATORS.refresh]
  ])]
]);
const OPENCODE_QUERY_NO_PARAMS = new Map();
// Directory/project selection is decided server-side (OPENCODE_DIRECTORY and
// the project registry), never from client query input.
const OPENCODE_QUERY_FORBIDDEN = new Set(["directory", "dir", "path", "workspace", "project", "projectid"]);
const OPENCODE_QUERY_MAX_PARAMS = 8;
const OPENCODE_QUERY_MAX_LENGTH = 1024;

/**
 * Validate the raw query (leading "?" included, or "") against the allowlist
 * for the HTTP method and policy path being served, and rebuild it
 * from the validated pairs only. Returns { query } where query is "" or
 * "?..." in canonical URLSearchParams encoding, or { error } (400).
 */
function buildOpenCodeUpstreamQuery(rawQuery, method, policyPath) {
  if (!rawQuery) return { query: "" };
  if (rawQuery.length > OPENCODE_QUERY_MAX_LENGTH) {
    return { error: "OpenCode proxy query is not allowed" };
  }
  const pairs = [...new URLSearchParams(rawQuery.slice(1)).entries()];
  if (pairs.length > OPENCODE_QUERY_MAX_PARAMS) {
    return { error: "OpenCode proxy query is not allowed" };
  }
  const allowlist = OPENCODE_QUERY_ALLOWLIST_BY_ROUTE.get(`${method} ${policyPath}`) || OPENCODE_QUERY_NO_PARAMS;
  const rebuilt = new URLSearchParams();
  const seen = new Set();
  for (const [name, value] of pairs) {
    if (OPENCODE_QUERY_FORBIDDEN.has(name.toLowerCase())) {
      return { error: `OpenCode proxy query parameter "${name}" is not allowed` };
    }
    const validate = allowlist.get(name);
    if (!validate) {
      return { error: `OpenCode proxy query parameter "${name}" is not allowed` };
    }
    if (seen.has(name)) {
      return { error: `OpenCode proxy query parameter "${name}" must not be repeated` };
    }
    if (!validate(value)) {
      return { error: `OpenCode proxy query parameter "${name}" has an invalid value` };
    }
    seen.add(name);
    rebuilt.append(name, value);
  }
  const query = rebuilt.toString();
  return { query: query ? `?${query}` : "" };
}

/**
 * Validate the client path once and build the OpenCode request target as a
 * plain string: fixed OpenCode origin + "/api/" + allowlisted path (+ query).
 * ONE canonical (decoded, normalized) path drives validation, the policy
 * classification, and the upstream URL, so the route DevMoter checks is the
 * route OpenCode serves. Returns { upstreamUrl, policyPath, upstreamAlias, query }
 * or { error }.
 */
export function buildOpenCodeUpstreamTarget(rawRequestUrl, method) {
  const raw = String(rawRequestUrl || "");
  if (!raw.startsWith(OPENCODE_PROXY_PREFIX)) {
    return { error: "OpenCode proxy path is invalid" };
  }
  const rest = raw.slice(OPENCODE_PROXY_PREFIX.length);
  const queryIndex = rest.indexOf("?");
  const rawPath = (queryIndex === -1 ? rest : rest.slice(0, queryIndex)) || "/";
  const rawQuery = queryIndex === -1 ? "" : rest.slice(queryIndex);

  if (!OPENCODE_SAFE_PATH.test(rawPath) || !OPENCODE_SAFE_QUERY.test(rawQuery)) {
    return { error: "OpenCode proxy path is not allowed" };
  }
  const canonicalPath = normalizeProxyRoutePath(rawPath);
  if (
    canonicalPath === null ||
    canonicalPath.includes("..") ||
    OPENCODE_SCHEME_SEGMENT.test(canonicalPath) ||
    CONTROL_CHARS.test(canonicalPath) ||
    !OPENCODE_SAFE_PATH.test(canonicalPath)
  ) {
    return { error: "OpenCode proxy path is not allowed" };
  }

  // Strip the optional client-side "/api" prefix; the upstream root is fixed.
  // The upstream-style alias does not grant access to adapter-owned operations.
  const upstreamAlias = canonicalPath === "/api" || canonicalPath.startsWith("/api/");
  const apiRelative = canonicalPath.slice(upstreamAlias ? "/api/".length : 1);
  if (apiRelative.startsWith("/")) {
    return { error: "OpenCode proxy path is not allowed" };
  }
  const policyPath = `/api/${apiRelative}`;
  const validatedQuery = isAdapterOwnedRoute(policyPath)
    ? { query: "" }
    : buildOpenCodeUpstreamQuery(rawQuery, method, policyPath);
  if (validatedQuery.error) return validatedQuery;
  const upstreamUrl = `${OPENCODE_ORIGIN}/api/${apiRelative}${validatedQuery.query}`;
  return { upstreamUrl, policyPath, upstreamAlias, query: validatedQuery.query };
}

// DevMoter's OpenCode session surface. The browser (and every other DevMoter
// caller) speaks one shape here; server/opencode-api.mjs translates it to the
// running OpenCode generation (server/opencode-adapter.mjs), so nothing outside
// the server knows which OpenCode version runs.
//   POST /session/{id}/prompt                     { text, model?, agent?, delivery? }
//   GET  /session/{id}/context                    DevMoter context items
//   GET  /session/active                          { [sessionID]: { type: "running" } }
//   POST /session/{id}/interrupt
//   GET  /session/{id}/permission                 DevMoter permissions
//   POST /session/{id}/permission/{rid}/reply     { decision, message? }
//   GET  /session/{id}/question                   DevMoter questions
//   POST /session/{id}/question/{rid}/reply       { answers: string[][] }
//   POST /session/{id}/question/{rid}/reject
//   GET  /event                                   canonical SSE events
const OPENCODE_SESSION_ROUTE = /^\/api\/session\/([^/]+)\/(prompt|context|interrupt|permission|question)(?:\/([^/]+)\/(reply|reject))?$/;
const OPENCODE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function openCodeAdapterFailure(res, error) {
  if (endIfResponseStarted(res)) return;
  if (error?.code === "BODY_ABORTED") return;
  if (error?.closeConnection) res.setHeader("connection", "close");
  const status = Number(error?.status);
  json(res, status >= 400 && status < 600 ? status : 502, {
    error: errorMessage(error),
    ...(error?.code ? { code: error.code } : {}),
    ...(Number.isFinite(error?.limitBytes) ? { limitBytes: error.limitBytes } : {})
  });
}

function badOpenCodeRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

async function readOpenCodeBody(req, limit) {
  try {
    const raw = await readBoundedBody(req, {
      maxBytes: limit,
      timeoutMs: OPENCODE_PROXY_BODY_TIMEOUT_MS
    });
    if (raw.length === 0) return {};
    return JSON.parse(raw.toString("utf8"));
  } catch (error) {
    if (error?.code === "BODY_TOO_LARGE" || error?.status === 413 || errorMessage(error) === "Request body too large") {
      throw Object.assign(new Error("Request body too large"), {
        status: 413,
        code: "BODY_TOO_LARGE",
        limitBytes: error?.limitBytes ?? limit,
        closeConnection: true
      });
    }
    if (error?.code === "BODY_TIMEOUT" || error?.status === 408) {
      throw Object.assign(new Error("Request body timed out"), {
        status: 408,
        code: "BODY_TIMEOUT",
        closeConnection: true
      });
    }
    if (error?.code === "BODY_ABORTED") {
      throw Object.assign(new Error("Request aborted"), { status: 499, code: "BODY_ABORTED" });
    }
    throw Object.assign(new Error("Request body must be JSON"), { status: 400 });
  }
}

function setOpenCodeSessionMode(sessionId, mode) {
  const normalized = parseAgentMode(mode);
  if (!normalized) return;
  openCodeSessionModes.set(sessionId, normalized);
}

// A session's execution mode is server-side state (#591): it is recorded when
// the session is created (from the create exchange) or changed through
// the dedicated agent endpoint, or resolved from the upstream session itself.
// It never comes from a per-request client header. Returns null when the mode
// cannot be verified, so guarded callers can fail closed.
async function resolveOpenCodeSessionMode(sessionId) {
  if (!sessionId) return null;
  if (openCodeSessionModes.has(sessionId)) {
    return openCodeSessionModes.get(sessionId);
  }
  try {
    const session = await openCode.session(sessionId, { signal: AbortSignal.timeout(2500) });
    // Fail closed: a session record carrying neither an agent nor a mode
    // cannot be verified, so it must not default to "build" (#591 audit).
    const resolved = modeFromAgent(session?.agent) || parseAgentMode(session?.mode);
    if (!resolved) return null;
    setOpenCodeSessionMode(sessionId, resolved);
    return resolved;
  } catch {
    return null;
  }
}

async function promptOpenCodeInSessionMode(sessionId, text, options = {}) {
  openCodeManager.beginRequest();
  try {
    await openCodeManager.ensureRunning();
    const mode = await resolveOpenCodeSessionMode(sessionId) || "plan";
    const prompt = isReadOnlyMode(mode) ? { text, agent: mode } : { text };
    const freeGuard = await openCodeFreeOnly.assertRequestAllowed({ sessionId, routeKind: "prompt" });
    if (freeGuard.active && freeGuard.model) prompt.model = freeGuard.model;
    return await openCode.prompt(sessionId, prompt, { ...options, readOnlyTools: readOnlyToolsFor(mode) });
  } finally {
    openCodeManager.endRequest();
  }
}

function tryParseJsonObject(buffer) {
  if (!buffer || !buffer.length) return null;
  try {
    const parsed = JSON.parse(buffer.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readOpenCodeProxyJson(body) {
  const limit = 8 * 1024 * 1024;
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("OpenCode JSON response exceeds the size limit");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
}

function writeProxyChunk(res, textOrBuffer, signal = null) {
  if (!textOrBuffer || !textOrBuffer.length || res.writableEnded || res.destroyed) return Promise.resolve(false);
  const chunk = typeof textOrBuffer === "string" ? Buffer.from(textOrBuffer, "utf8") : textOrBuffer;
  return writeWithBackpressure(res, chunk, signal);
}

async function opencodeSessionRoute(req, res, pathname) {
  if (pathname === "/api/event") {
    if (req.method !== "GET") return false;
    await opencodeEvents(req, res);
    return true;
  }
  if (pathname === "/api/session/active") {
    if (req.method !== "GET") return false;
    try {
      json(res, 200, await openCode.active());
    } catch (error) {
      openCodeAdapterFailure(res, error);
    }
    return true;
  }
  const match = pathname.match(OPENCODE_SESSION_ROUTE);
  if (!match) return false;
  const [, sessionId, operation, requestId = null, action] = match;
  if (!OPENCODE_ID.test(sessionId) || (requestId !== null && !OPENCODE_ID.test(requestId))) {
    json(res, 400, { error: "OpenCode session or request id is invalid" });
    return true;
  }
  const subroute = action ? `${operation}/${action}` : operation;
  const allowed = {
    prompt: "POST",
    context: "GET",
    interrupt: "POST",
    permission: "GET",
    "permission/reply": "POST",
    question: "GET",
    "question/reply": "POST",
    "question/reject": "POST"
  }[subroute];
  if (!allowed || (subroute.includes("/") ? !requestId : requestId)) {
    json(res, 404, { error: "Unknown OpenCode session route" });
    return true;
  }
  if (req.method !== allowed) {
    json(res, 405, { error: `Use ${allowed} for this OpenCode session route` });
    return true;
  }

  // #591: the session mode is server-side state; the x-pocket-agent-mode
  // header is not an authorization input and is ignored.
  const sessionMode = await resolveOpenCodeSessionMode(sessionId);
  const sandboxPolicy = externalBackendSandboxPolicy("opencode");

  try {
    if (subroute === "prompt") {
      if (!sandboxPolicy.allowed) {
        json(res, 409, { error: sandboxPolicy.reason, sandbox: sandboxPolicy });
        return true;
      }
      const body = await readOpenCodeBody(req, resolveOpenCodeRouteBodyLimit("POST", "/api/session/{id}/prompt"));
      let prompt;
      try {
        prompt = parseDevMoterPrompt(body);
      } catch (error) {
        throw badOpenCodeRequest(errorMessage(error));
      }
      // The prompt body's agent is an explicit operation parameter: a
      // read-only agent is an allowed per-request downgrade, but it can
      // never escalate a read-only session. An unverifiable session mode
      // fails closed to read-only for this request.
      const promptAgentMode = modeFromAgent(prompt.agent);
      const verifiedMode = sessionMode || "plan";
      if (isReadOnlyMode(verifiedMode) && promptAgentMode && !isReadOnlyMode(promptAgentMode)) {
        json(res, 403, { error: `${verifiedMode} mode blocks switching to non-read-only agent "${prompt.agent}"`, mode: verifiedMode });
        return true;
      }
      const effectiveMode = resolveEffectiveAgentMode(verifiedMode, promptAgentMode);
      if (isReadOnlyMode(effectiveMode)) prompt.agent = effectiveMode;
      if (promptAgentMode && isReadOnlyMode(promptAgentMode)) {
        const { generation } = await openCode.info();
        if (generation === OPENCODE_API_V2) setOpenCodeSessionMode(sessionId, promptAgentMode);
      }
      const freeGuard = await openCodeFreeOnly.assertRequestAllowed({
        req,
        body,
        sessionId,
        routeKind: "prompt",
        explicitModel: prompt.model || null
      });
      if (freeGuard.active && freeGuard.model) prompt.model = freeGuard.model;
      const openCodeUploadIds = extractOpenCodeUploadIds(prompt.text);
      prompt.text = await materializeOpenCodeUploadText(prompt.text, attachmentPrincipalForRequest(req));
      try {
        await uploadRegistry.withInUse(openCodeUploadIds, () =>
          openCode.prompt(sessionId, prompt, { readOnlyTools: readOnlyToolsFor(effectiveMode) })
        );
      } catch (error) {
        if (freeGuard.active) {
          const handled = openCodeFreeOnly.handleUpstreamError(error, error?.status);
          if (handled.quotaExhausted) {
            json(res, handled.status, {
              error: "Free-only mode: free quota exhausted and paid fallback is disabled",
              code: handled.code,
              freeOnly: true,
              freeOnlyNoFallback: true,
              detail: errorMessage(error)
            });
            return true;
          }
        }
        throw error;
      }
      if (openCodeUploadIds.length) {
        const maxHoldMs = Math.max(attachmentQuotaConfig.ttlMs, attachmentQuotaConfig.inUseGraceMs) * 2;
        const leaseDeadline = AbortSignal.timeout(maxHoldMs);
        let leaseReleased = false;
        const releaseLease = uploadRegistry.holdSessionLeases(
          `opencode:${sessionId}`,
          openCodeUploadIds,
          { maxHoldMs }
        );
        const finishLease = () => {
          if (leaseReleased) return;
          leaseReleased = true;
          releaseLease();
        };
        void (async () => {
          while (!leaseReleased && !leaseDeadline.aborted) {
            try {
              await openCode.waitForIdle(sessionId, { signal: leaseDeadline });
              finishLease();
              return;
            } catch {
              if (leaseReleased || leaseDeadline.aborted) return;
              await new Promise(resolve => {
                const retryTimer = setTimeout(resolve, 5000);
                if (typeof retryTimer.unref === "function") retryTimer.unref();
                leaseDeadline.addEventListener("abort", () => {
                  clearTimeout(retryTimer);
                  resolve();
                }, { once: true });
              });
            }
          }
          finishLease();
        })();
      }
      const confirmedModel = freeGuard.active && freeGuard.model ? freeGuard.model : (prompt.model || null);
      json(res, 200, {
        ok: true,
        ...(confirmedModel ? { model: confirmedModel } : {}),
        ...(freeGuard.active ? { freeOnly: true } : {})
      });
    } else if (subroute === "context") {
      json(res, 200, await openCode.context(sessionId));
    } else if (subroute === "interrupt") {
      uploadRegistry.releaseSessionLeases(`opencode:${sessionId}`);
      await openCode.interrupt(sessionId);
      json(res, 200, { ok: true });
    } else if (subroute === "permission") {
      json(res, 200, await openCode.permissions(sessionId));
    } else if (subroute === "permission/reply") {
      const body = await readOpenCodeBody(req, resolveOpenCodeRouteBodyLimit("POST", "/api/session/{id}/permission/{rid}/reply"));
      const decision = parsePermissionDecision(body?.decision);
      if (!decision) throw badOpenCodeRequest("decision must be once, always or reject");
      if (!sandboxPolicy.allowed && decision !== "reject") {
        json(res, 409, { error: sandboxPolicy.reason, sandbox: sandboxPolicy });
        return true;
      }
      await openCode.replyPermission(sessionId, requestId, decision, typeof body?.message === "string" ? body.message : undefined);
      json(res, 200, { ok: true });
    } else if (subroute === "question") {
      json(res, 200, await openCode.questions(sessionId));
    } else if (subroute === "question/reply") {
      const body = await readOpenCodeBody(req, resolveOpenCodeRouteBodyLimit("POST", "/api/session/{id}/question/{rid}/reply"));
      let answers;
      try {
        answers = parseQuestionAnswers(body?.answers);
      } catch (error) {
        throw badOpenCodeRequest(errorMessage(error));
      }
      await openCode.replyQuestion(sessionId, requestId, answers);
      json(res, 200, { ok: true });
    } else if (subroute === "question/reject") {
      await openCode.rejectQuestion(sessionId, requestId);
      json(res, 200, { ok: true });
    }
  } catch (error) {
    if (error instanceof OpenCodeFreeOnlyError) {
      json(res, error.status, formatFreeOnlyErrorBody(error));
      return true;
    }
    openCodeAdapterFailure(res, error);
  }
  return true;
}

// The event stream names no project (EventSource sends no headers), so it
// listens to every registered project directory besides OPENCODE_DIRECTORY.
// Open OpenCode event streams that should also follow a newly added project.
const openCodeEventFollowers = new Set();

async function openCodeProjectEventDirectories() {
  const base = await realpath(OPENCODE_DIRECTORY).catch(() => resolve(OPENCODE_DIRECTORY));
  const directories = new Set();
  for (const project of await readProjectRegistry().catch(() => [])) {
    try {
      const actual = await normalizeExistingProjectPath(project.path);
      if (actual !== base) directories.add(actual);
    } catch {
      // Skip projects whose folder is gone or no longer allowed.
    }
  }
  return [...directories];
}

// The running generation's event stream, rewritten frame by frame into the
// canonical vocabulary (server/opencode-adapter.mjs canonicalOpenCodeEvent).
async function opencodeEvents(req, res) {
  let generation;
  let path;
  try {
    ({ generation } = await openCode.info());
    path = await openCode.eventPath();
  } catch (error) {
    json(res, 502, { error: "OpenCode version detection failed", detail: errorMessage(error) });
    return;
  }

  const sseScope = resolveSseRequestScope(req);
  const upstreamAbort = new AbortController();
  const abortUpstream = () => upstreamAbort.abort();
  const subscriptionId = sseSubscriptions.register({
    scope: sseScope,
    sessionId: req.authSession?.id ?? null,
    close: () => {
      abortUpstream();
      endIfResponseStarted(res);
    }
  });
  const unbindClientLifecycle = bindClientLifecycle(req, res, {
    onDisconnect: () => {
      sseSubscriptions.unregister(subscriptionId);
      abortUpstream();
    },
    onTimeout: () => {
      sseSubscriptions.unregister(subscriptionId);
      abortUpstream();
      endIfResponseStarted(res);
    }
  });
  const streams = [];
  try {
    // OpenCode publishes events per directory, and sessions run in their
    // project's directory, so follow OPENCODE_DIRECTORY and every project.
    const openStream = async (headers, signal = upstreamAbort.signal) => {
      const upstream = await fetchWithConnectTimeout(
        fetch,
        OPENCODE_ORIGIN + path,
        { headers },
        { signal, connectTimeoutMs: OPENCODE_SSE_CONNECT_TIMEOUT_MS }
      );
      const ok = upstream.ok && upstream.body && String(upstream.headers.get("content-type") || "").includes("text/event-stream");
      if (!ok) cancelResponseBody(upstream);
      return { upstream, ok };
    };
    const primary = await openStream(await openCodeHeadersForRequest(req, { accept: "text/event-stream" }));
    if (!primary.ok) {
      json(res, 502, { error: `OpenCode event stream ${path} answered HTTP ${primary.upstream.status}` });
      return;
    }
    streams.push({ upstream: primary.upstream, abort: upstreamAbort, isPrimary: true });
    const followProjects = !req.headers["x-pocket-project-id"];
    const followed = new Set();
    const openExtra = async directory => {
      followed.add(directory);
      const extraAbort = new AbortController();
      const extraSignal = AbortSignal.any([upstreamAbort.signal, extraAbort.signal]);
      const extra = await openStream(
        openCodeHeaders({ "x-opencode-directory": directory, accept: "text/event-stream" }),
        extraSignal
      );
      if (!extra.ok) return null;
      if (upstreamAbort.signal.aborted || res.writableEnded || res.destroyed) {
        extraAbort.abort();
        cancelResponseBody(extra.upstream);
        return null;
      }
      const entry = { upstream: extra.upstream, abort: extraAbort, signal: extraSignal, isPrimary: false };
      streams.push(entry);
      return entry;
    };
    if (followProjects) {
      for (const directory of await openCodeProjectEventDirectories()) {
        try {
          await openExtra(directory);
        } catch {
          if (upstreamAbort.signal.aborted) throw new Error("aborted");
          // A project whose stream fails must not take the others down.
        }
      }
    }
    if (endIfResponseStarted(res)) return;
    res.writeHead(200, {
      ...PROXY_SECURITY_HEADERS,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive"
    });
    const pump = async entry => {
      const read = createSseReader();
      const decoder = new TextDecoder();
      const streamSignal = entry.signal || upstreamAbort.signal;
      const emitFrames = async chunk => {
        for (const frame of read(chunk)) {
          const event = canonicalOpenCodeEvent(generation, frame);
          if (event && !res.writableEnded && !res.destroyed) {
            const eventSessionId = String(
              event.properties?.info?.id ??
              event.properties?.sessionID ??
              event.properties?.id ??
              ""
            );
            if (event.type === "session.deleted") {
              if (eventSessionId) {
                openCodeSessionModes.delete(eventSessionId);
                uploadRegistry.releaseSessionLeases(`opencode:${eventSessionId}`);
              }
            } else if (
              eventSessionId &&
              (
                event.type === "session.idle" ||
                event.type === "session.error" ||
                (event.type === "session.status" && event.properties?.status?.type === "idle")
              )
            ) {
              uploadRegistry.releaseSessionLeases(`opencode:${eventSessionId}`);
            }
            if (isScopeRevoked(sseScope)) {
              sseSubscriptions.unregister(subscriptionId);
              abortUpstream();
              endIfResponseStarted(res);
              return;
            }
            if (!canDeliverOpenCodeEvent(sseScope, event)) {
              continue;
            }
            const { value: sanitizedEvent } = sanitizeInlineImages(event);
            const { serialized } = enforcePayloadSizeLimit(redactJsonSecrets(sanitizedEvent), {
              maxBytes: DEFAULT_SSE_EVENT_MAX_BYTES,
              label: "opencode.sse.event"
            });
            const ok = await writeWithBackpressure(
              res,
              "data: " + serialized + "\n\n",
              streamSignal
            );
            if (!ok) return;
          }
        }
      };
      try {
        await readStreamWithIdleTimeout(entry.upstream.body, {
          idleTimeoutMs: OPENCODE_SSE_IDLE_TIMEOUT_MS,
          signal: streamSignal,
          shouldStop: () => res.writableEnded || res.destroyed,
          onTimeout: () => {
            if (entry.isPrimary) abortUpstream();
            else entry.abort.abort();
          },
          onChunk: async value => {
            await emitFrames(decoder.decode(value, { stream: true }));
          },
          onDone: async () => {
            const tail = decoder.decode();
            if (tail && !res.writableEnded && !res.destroyed) {
              await emitFrames(tail);
            }
          }
        });
      } finally {
        if (!entry.isPrimary) entry.abort.abort();
      }
    };
    // The primary stream ends the response; extra project streams only add events.
    for (const extra of streams.slice(1)) void pump(extra).catch(() => {});
    const follow = directory => {
      if (followed.has(directory) || upstreamAbort.signal.aborted || res.writableEnded || res.destroyed) return;
      void (async () => {
        const base = await realpath(OPENCODE_DIRECTORY).catch(() => resolve(OPENCODE_DIRECTORY));
        if (directory === base) return;
        const entry = await openExtra(directory);
        if (entry) await pump(entry);
      })().catch(() => {});
    };
    if (followProjects) openCodeEventFollowers.add(follow);
    try {
      await pump(streams[0]);
    } finally {
      openCodeEventFollowers.delete(follow);
    }
    endIfResponseStarted(res);
  } catch (error) {
    if (error?.name === "TimeoutError") {
      if (endIfResponseStarted(res)) return;
      json(res, 504, { error: "OpenCode event stream timed out" });
      return;
    }
    if (upstreamAbort.signal.aborted) {
      endIfResponseStarted(res);
      return;
    }
    openCodeAdapterFailure(res, error);
  } finally {
    unbindClientLifecycle();
    abortUpstream();
    for (const entry of streams) {
      entry.abort?.abort();
      cancelResponseBody(entry.upstream);
    }
  }
}

async function proxy(req, res, { upstreamUrl, policyPath }) {
  const sessionId = sessionIdFromOpenCodePath(policyPath);
  const isSessionCreate = req.method === "POST" && isSessionCreateRoute(policyPath);
  const isSessionAgentUpdate = req.method === "POST" && Boolean(sessionId) && isSessionAgentRoute(policyPath);
  const isSessionModelUpdate = req.method === "POST" && Boolean(sessionId) && /^\/api\/session\/[^/]+\/model$/.test(policyPath);
  const isSessionCommand = req.method === "POST" && Boolean(sessionId) && /^\/api\/session\/[^/]+\/command$/.test(policyPath);

  // Only POST may change a session's agent. Any other method on the agent
  // route is rejected here, before anything is forwarded, so a method
  // variant cannot bypass the transition guard.
  if (req.method !== "POST" && Boolean(sessionId) && isSessionAgentRoute(policyPath)) {
    json(res, 405, { error: "Session agent updates require POST" });
    return;
  }
  if (isAdapterOwnedRoute(policyPath)) {
    json(res, 404, { error: "This OpenCode session route is served by DevMoter at /api/opencode/session/{id}/…" });
    return;
  }

  // Deny-by-default (#588): only allowlisted method + route pairs are
  // forwarded; anything else is rejected without contacting upstream.
  const route = classifyProxyRoute(req.method, policyPath);
  if (!route) {
    json(res, 404, { error: "OpenCode proxy route is not allowed" });
    return;
  }

  if (route.kind === "write") {
    const sandboxPolicy = externalBackendSandboxPolicy("opencode");
    if (!sandboxPolicy.allowed) {
      json(res, 409, { error: sandboxPolicy.reason, sandbox: sandboxPolicy });
      return;
    }
    // Agent transitions have a separate guard below so plan/ask can still
    // switch to another read-only mode without granting write access.
    if (sessionId && !isSessionAgentUpdate) {
      const mode = await resolveOpenCodeSessionMode(sessionId);
      if (!mode) {
        json(res, 403, { error: "Session mode could not be verified", mode: null });
        return;
      }
      if (isReadOnlyMode(mode)) {
        json(res, 403, {
          error: isDirectMutationRoute(policyPath)
            ? `${mode} mode blocks direct shell and command mutations`
            : `${mode} mode blocks write operations`,
          mode
        });
        return;
      }
    }
  }

  let body;
  if (req.method !== "GET" && req.method !== "HEAD") {
    const maxBodyBytes = resolveOpenCodeRouteBodyLimit(req.method, route.template);
    try {
      body = await readBoundedBody(req, {
        maxBytes: maxBodyBytes,
        timeoutMs: OPENCODE_PROXY_BODY_TIMEOUT_MS
      });
    } catch (error) {
      if (error?.code === "BODY_TOO_LARGE" || error?.status === 413 || error?.message === "Request body too large") {
        res.setHeader("connection", "close");
        json(res, 413, {
          error: "Request body too large",
          code: "BODY_TOO_LARGE",
          limitBytes: maxBodyBytes
        });
        return;
      }
      if (error?.code === "BODY_TIMEOUT" || error?.status === 408) {
        res.setHeader("connection", "close");
        json(res, 408, {
          error: "Request body timed out",
          code: "BODY_TIMEOUT"
        });
        return;
      }
      if (error?.code === "BODY_ABORTED") {
        endIfResponseStarted(res);
        return;
      }
      throw error;
    }
  }

  // Mode bookkeeping comes from the create exchange, never headers (#591):
  // a session's initial mode is the create body's agent/mode (an explicit
  // creation-time choice by the authenticated owner), corrected by the mode
  // the upstream reports for the created session, and the only later
  // mutation is the dedicated agent endpoint below.
  const reqJson = (isSessionCreate || isSessionAgentUpdate || isSessionModelUpdate || isSessionCommand)
    ? tryParseJsonObject(body)
    : null;
  const bodyAgentMode = reqJson ? (modeFromAgent(reqJson.agent) || parseAgentMode(reqJson.mode)) : null;
  const initialCreateMode = isSessionCreate ? (bodyAgentMode || "build") : null;

  const freeOnlyRouteKind = isSessionCreate
    ? "session_create"
    : isSessionModelUpdate
      ? "session_model"
      : isSessionCommand
        ? "command"
        : null;
  let freeOnlyActive = false;
  if (freeOnlyRouteKind) {
    try {
      const freeGuard = await openCodeFreeOnly.assertRequestAllowed({
        req,
        body: reqJson || {},
        sessionId,
        routeKind: freeOnlyRouteKind
      });
      freeOnlyActive = freeGuard.active;
    } catch (error) {
      if (error instanceof OpenCodeFreeOnlyError) {
        json(res, error.status, formatFreeOnlyErrorBody(error));
        return;
      }
      throw error;
    }
  }

  // Mode transitions are authorized here, before anything is forwarded: a
  // read-only session cannot be moved to a non-read-only mode, and an
  // unverifiable current mode fails closed.
  let agentUpdateCurrentMode = null;
  if (isSessionAgentUpdate) {
    agentUpdateCurrentMode = sessionId ? await resolveOpenCodeSessionMode(sessionId) : null;
    if (!agentUpdateCurrentMode) {
      json(res, 403, { error: "Session mode could not be verified", mode: null });
      return;
    }
    if (isReadOnlyMode(agentUpdateCurrentMode) && (!bodyAgentMode || !isReadOnlyMode(bodyAgentMode))) {
      json(res, 403, {
        error: `${agentUpdateCurrentMode} mode blocks switching to non-read-only agent "${bodyAgentMode || "build"}"`,
        mode: agentUpdateCurrentMode
      });
      return;
    }
    if (isReadOnlyMode(bodyAgentMode)) setOpenCodeSessionMode(sessionId, bodyAgentMode);
  }
  const upstreamAbort = new AbortController();
  let upstreamTimedOut = false;
  const abortUpstream = () => {
    upstreamAbort.abort();
  };
  let upstreamTimer = setTimeout(() => {
    upstreamTimedOut = true;
    abortUpstream();
  }, OPENCODE_PROXY_UPSTREAM_TIMEOUT_MS);
  const clearUpstreamTimer = () => {
    if (upstreamTimer !== null) {
      clearTimeout(upstreamTimer);
      upstreamTimer = null;
    }
  };
  const unbindClientLifecycle = bindClientLifecycle(req, res, {
    onDisconnect: abortUpstream,
    onTimeout: () => {
      abortUpstream();
      endIfResponseStarted(res);
    },
    ignoreCloseWhenEnded: true
  });
  const expectsEventStream = req.method === "GET" && (
    policyPath === "/api/event" ||
    policyPath === "/event" ||
    policyPath === "/api/global/event" ||
    policyPath === "/global/event" ||
    String(req.headers.accept || "").toLowerCase().includes("text/event-stream")
  );
  let upstream = null;

  try {
    const requestHeaders = await openCodeHeadersForRequest(req, {
      "content-type": req.headers["content-type"] || "application/json",
      "accept": req.headers["accept"] || "*/*"
    }, policyPath);
    try {
      upstream = await fetchWithConnectTimeout(
        fetch,
        upstreamUrl,
        {
          method: req.method,
          headers: requestHeaders,
          body,
          redirect: "error"
        },
        {
          signal: upstreamAbort.signal,
          connectTimeoutMs: expectsEventStream ? OPENCODE_SSE_CONNECT_TIMEOUT_MS : 0
        }
      );
    } catch (error) {
      if (endIfResponseStarted(res)) return;
      if (upstreamTimedOut || error?.name === "TimeoutError") {
        console.warn("OpenCode upstream timed out", redactLog(`${req.method} ${policyPath}`));
        json(res, 504, { error: "OpenCode upstream request timed out", code: "UPSTREAM_TIMEOUT" });
        return;
      }
      console.warn("OpenCode upstream unavailable", redactLog(`${req.method} ${policyPath}: ${errorMessage(error)}`));
      json(res, 502, { error: "OpenCode upstream is unavailable. Check that OpenCode is running and try again." });
      return;
    }

    if (freeOnlyActive && (upstream.status === 402 || upstream.status === 429)) {
      openCodeFreeOnly.handleUpstreamError(null, upstream.status);
    }

    const { headers, rawContentType, mediaType } = buildProxyResponseHeaders(
      upstream.headers,
      upstream.status,
      redactText
    );
    if (mediaType === "text/event-stream") {
      clearUpstreamTimer();
    }

    if (endIfResponseStarted(res)) return;

    if (!upstream.body) {
      res.writeHead(upstream.status, headers);
      res.end();
      return;
    }

    if (mediaType === "application/json" || mediaType.endsWith("+json")) {
      let payload;
      let redacted;
      try {
        payload = await readOpenCodeProxyJson(upstream.body);
        const { value: sanitizedPayload } = sanitizeInlineImages(payload);
        const { serialized, truncated } = enforcePayloadSizeLimit(redactJsonSecrets(sanitizedPayload), {
          maxBytes: DEFAULT_HISTORY_PAYLOAD_MAX_BYTES,
          label: "opencode.proxy.json"
        });
        if (truncated) {
          json(res, 502, { error: "OpenCode returned an oversized JSON response" });
          return;
        }
        redacted = serialized;
      } catch {
        if (upstreamTimedOut) {
          json(res, 504, { error: "OpenCode upstream request timed out", code: "UPSTREAM_TIMEOUT" });
          return;
        }
        json(res, 502, { error: "OpenCode returned an invalid or oversized JSON response" });
        return;
      }
      if (endIfResponseStarted(res)) return;
      if (isSessionCreate && upstream.ok) {
        const createdSession = payload?.data ?? payload;
        const createdId = typeof createdSession?.id === "string" ? createdSession.id : "";
        if (createdId) {
          const upstreamMode = modeFromAgent(createdSession?.agent) || parseAgentMode(createdSession?.mode);
          setOpenCodeSessionMode(createdId, upstreamMode || initialCreateMode);
        }
      }
      headers["content-type"] = `${mediaType}; charset=utf-8`;
      res.writeHead(upstream.status, headers);
      res.end(redacted);
      return;
    }

    const textual = isTextualProxyMediaType(rawContentType);
    let decoder = null;
    if (textual) {
      try {
        const charset = mediaType === "text/event-stream"
          ? "utf-8"
          : new MIMEType(rawContentType).params.get("charset") ?? "utf-8";
        decoder = new TextDecoder(charset);
      } catch {
        json(res, 502, { error: "OpenCode returned an unsupported text encoding" });
        return;
      }
      if (mediaType === "text/plain" || mediaType === "text/event-stream") {
        headers["content-type"] = `${mediaType}; charset=utf-8`;
      }
    }
    res.writeHead(upstream.status, headers);
    const isSseResponse = mediaType === "text/event-stream";
    const redactor = textual
      ? createStreamingTextRedactor(REDACTED_SECRETS)
      : createStreamingBufferRedactor(REDACTED_SECRETS);

    await readStreamWithIdleTimeout(upstream.body, {
      idleTimeoutMs: isSseResponse ? OPENCODE_SSE_IDLE_TIMEOUT_MS : 0,
      signal: upstreamAbort.signal,
      shouldStop: () => res.writableEnded || res.destroyed,
      onTimeout: abortUpstream,
      onChunk: async value => {
        const out = textual
          ? redactor.push(decoder.decode(value, { stream: true }))
          : redactor.push(value);
        await writeProxyChunk(res, out, upstreamAbort.signal);
      },
      onDone: async () => {
        const tail = textual
          ? redactor.push(decoder.decode()) + redactor.flush()
          : redactor.flush();
        await writeProxyChunk(res, tail, upstreamAbort.signal);
      }
    });
    endIfResponseStarted(res);
  } catch (error) {
    if (upstreamTimedOut) {
      if (res.headersSent) {
        if (!res.destroyed) res.destroy();
        return;
      }
      json(res, 504, { error: "OpenCode upstream request timed out", code: "UPSTREAM_TIMEOUT" });
      return;
    }
    if (endIfResponseStarted(res)) return;
    throw error;
  } finally {
    clearUpstreamTimer();
    unbindClientLifecycle();
    abortUpstream();
    cancelResponseBody(upstream);
  }
}

async function codexRpc(req, res) {
  try {
    const payload = await readJson(req, 2 * 1024 * 1024);
    const method = payload?.method;
    let params = payload?.params ?? {};

    if (!isAllowedCodexRpc(method)) {
      json(res, 400, { error: "Codex RPC method is not allowed" });
      return;
    }

    if (/^(?:thread|turn)\//.test(String(method)) && (!params || typeof params !== "object" || Array.isArray(params))) {
      json(res, 400, { error: "Codex thread and turn params must be an object" });
      return;
    }

    const paramCheck = validateCodexRpcParams(method, params);
    if (!paramCheck.ok) {
      json(res, 400, {
        error: paramCheck.error,
        ...(paramCheck.code ? { code: paramCheck.code } : {})
      });
      return;
    }

    const authorityOverride = codexRpcAuthorityOverride(method, params);
    if (authorityOverride === "cwd") {
      json(res, 400, { error: "Codex cwd must be selected by registered project id" });
      return;
    }
    if (authorityOverride) {
      json(res, 400, {
        error: `Codex ${authorityOverride} is controlled by the DevMoter host and cannot be set by clients`,
        code: "DEVMOTER_CODEX_AUTHORITY_OVERRIDE"
      });
      return;
    }

    if (method === "turn/start" || method === "turn/steer") {
      try {
        assertExternalBackendExecutionAllowed("codex");
      } catch (error) {
        json(res, Number(error?.statusCode || 409), {
          error: errorMessage(error),
          code: error?.code || "DEVMOTER_SANDBOX_REQUIRED"
        });
        return;
      }
    }

    if (method === "thread/start") {
      const projectId = String(params.projectId || "").trim();
      const nextParams = { ...params };
      delete nextParams.projectId;

      if (projectId) {
        try {
          const project = await getProjectById(projectId);
          nextParams.cwd = project.path;
        } catch {
          json(res, 400, { error: "Registered project not found or unavailable" });
          return;
        }
      }

      params = nextParams;
    }

    const inventoryMethod = new Set([
      "plugin/installed",
      "plugin/list",
      "mcpServerStatus/list",
      "skills/list"
    ]).has(method);

    const codexUploadIds = extractCodexUploadIds(method, params);
    params = await materializeCodexUploadInputs(method, params, attachmentPrincipalForRequest(req));

    const result = await uploadRegistry.withInUse(codexUploadIds, () =>
      codex.request(
        method,
        params,
        inventoryMethod ? { timeoutMs: 8000 } : {}
      )
    );
    if (codexUploadIds.length) {
      const threadId = String(params?.threadId || result?.turn?.threadId || result?.threadId || "").trim();
      if (threadId) {
        uploadRegistry.holdSessionLeases(`codex:${threadId}`, codexUploadIds);
      }
    }
    const { value: sanitizedResult } = sanitizeInlineImages(result);
    const { truncated } = enforcePayloadSizeLimit(redactJsonSecrets({ result: sanitizedResult }), {
      maxBytes: DEFAULT_HISTORY_PAYLOAD_MAX_BYTES,
      label: "codex.rpc.result"
    });
    if (truncated) {
      json(res, 502, { error: "Codex RPC response exceeded size limit" });
      return;
    }
    json(res, 200, { result: sanitizedResult });
  } catch (error) {
    const rawMessage = errorMessage(error);
    const message = rpcErrorMessage(error, { secrets: REDACTED_SECRETS, homeDir: HOME_DIR });
    const status = Number(error?.status || (rawMessage === "Request body too large" ? 413 : 502));
    const code = launchCode(error) || error?.code;
    json(res, status, {
      error: message,
      ...(code ? { code } : {})
    });
  }
}

async function codexUpload(req, res) {
  const principal = attachmentPrincipalForRequest(req);
  const slot = uploadConcurrencyLimiter.acquire(principal);
  if (!slot.allowed) {
    res.setHeader("retry-after", String(slot.retryAfterSec || 1));
    json(res, slot.status || 429, { error: slot.error, code: slot.code });
    return;
  }

  let reservation = null;
  let writtenPath = "";
  try {
    const contentType = String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
    let name = "attachment";
    let verified = null;
    let size = 0;
    let finalPath = "";

    if (contentType === "application/json") {
      const payload = await readJson(req, 24 * 1024 * 1024);
      name = String(payload?.name || "attachment");
      const mime = String(payload?.type || "application/octet-stream");
      const data = String(payload?.data || "");

      const { mime: dataUrlMime, buffer } = decodeUploadDataUrl(data);
      verified = verifyUploadAttachment({
        buffer,
        declaredMime: mime,
        dataUrlMime,
        fileName: name
      });
      size = buffer.length;
      reservation = await uploadRegistry.reserve({ principal, bytes: size });

      await mkdir(UPLOAD_DIR, { recursive: true, mode: 0o700 });
      const { path } = createUploadPath(UPLOAD_DIR, name);
      await writeFile(path, buffer, { mode: 0o600 });
      writtenPath = path;
      finalPath = path;
    } else {
      const encodedName = String(req.headers["x-devmoter-file-name"] || req.headers["x-upload-name"] || "attachment");
      try { name = decodeURIComponent(encodedName); } catch { name = encodedName; }
      await mkdir(UPLOAD_DIR, { recursive: true, mode: 0o700 });
      const { path } = createUploadPath(UPLOAD_DIR, name);
      writtenPath = path;
      const streamed = await streamRequestToFile(req, {
        targetPath: path,
        maxBytes: attachmentQuotaConfig.maxFileBytes,
        mode: 0o600
      });
      size = streamed.size;
      const sample = await readFileBytesBounded(path, attachmentQuotaConfig.maxFileBytes);
      verified = verifyUploadAttachment({
        buffer: sample,
        declaredMime: String(req.headers["x-upload-type"] || contentType || "application/octet-stream"),
        fileName: name
      });
      reservation = await uploadRegistry.reserve({ principal, bytes: size });
      finalPath = path;
    }

    const uploadId = uploadRegistry.commit(reservation, {
      path: finalPath,
      name,
      type: verified.mime,
      size,
      principal
    });
    reservation = null;
    writtenPath = "";

    json(res, 200, {
      ok: true,
      uploadId,
      name,
      type: verified.mime,
      size
    });
  } catch (error) {
    if (reservation) uploadRegistry.abort(reservation);
    if (writtenPath) {
      const { rm } = await import("node:fs/promises");
      await rm(writtenPath, { force: true }).catch(() => {});
    }
    const message = errorMessage(error);
    const status = Number(error?.status || error?.statusCode || (message === "Request body too large" ? 413 : 400));
    if (error?.retryAfterSec) res.setHeader("retry-after", String(error.retryAfterSec));
    json(res, status, {
      error: message,
      ...(error?.code ? { code: error.code } : {})
    });
  } finally {
    slot.release();
  }
}

async function codexUploadDelete(req, res, uploadId) {
  try {
    let entry;
    try {
      entry = uploadRegistry.get(uploadId);
    } catch {
      json(res, 404, { error: "Attachment not found" });
      return;
    }
    const principal = attachmentPrincipalForRequest(req);
    if (entry.principal && entry.principal !== principal) {
      json(res, 403, { error: "Forbidden" });
      return;
    }
    await uploadRegistry.remove(uploadId);
    json(res, 200, { ok: true, id: uploadId });
  } catch (error) {
    json(res, Number(error?.status || 500), { error: errorMessage(error) });
  }
}

async function codexApproval(req, res) {
  try {
    const payload = await readJson(req);
    const decision = String(payload?.decision || "");
    const sandboxPolicy = externalBackendSandboxPolicy("codex");
    if (!sandboxPolicy.allowed && (decision === "accept" || decision === "acceptForSession")) {
      json(res, 409, { error: sandboxPolicy.reason, sandbox: sandboxPolicy });
      return;
    }
    await codex.respondApproval(payload?.id, payload?.decision);
    json(res, 200, { ok: true });
  } catch (error) {
    json(res, Number(error?.statusCode || 400), {
      error: errorMessage(error)
    });
  }
}

async function codexEvents(req, res) {
  const sseScope = resolveSseRequestScope(req);
  const health = await codex.health();
  if (!health.online) {
    json(res, 503, health);
    return;
  }

  if (endIfResponseStarted(res)) return;
  res.writeHead(200, {
    ...PROXY_SECURITY_HEADERS,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "connection": "keep-alive",
    "x-accel-buffering": "no"
  });

  let subscriptionId = null;
  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    if (isScopeRevoked(sseScope)) {
      cleanup();
      endIfResponseStarted(res);
      return;
    }
    if (!canDeliverCodexEvent(sseScope, event, data)) return;
    const { value: sanitizedData } = sanitizeInlineImages(data);
    const { serialized } = enforcePayloadSizeLimit(redactJsonSecrets(sanitizedData), {
      maxBytes: DEFAULT_SSE_EVENT_MAX_BYTES,
      label: "codex.sse.event"
    });
    res.write(`event: ${redactText(event)}\n`);
    res.write(`data: ${serialized}\n\n`);
  };

  const onNotification = event => send("notification", event);
  const onServerRequest = event => send("server-request", event);
  const onOffline = event => send("offline", event);
  const onOnline = event => send("online", event);
  const onSleeping = event => send("sleeping", event);

  codex.on("notification", onNotification);
  codex.on("server-request", onServerRequest);
  codex.on("offline", onOffline);
  codex.on("online", onOnline);
  codex.on("sleeping", onSleeping);

  send("ready", { online: true, sleeping: Boolean(health.sleeping) });

  const heartbeat = setInterval(() => {
    if (isScopeRevoked(sseScope)) {
      cleanup();
      endIfResponseStarted(res);
      return;
    }
    if (!res.writableEnded && !res.destroyed) {
      res.write(": heartbeat\n\n");
    }
  }, 20000);

  const cleanup = () => {
    clearInterval(heartbeat);
    if (subscriptionId) sseSubscriptions.unregister(subscriptionId);
    codex.off("notification", onNotification);
    codex.off("server-request", onServerRequest);
    codex.off("offline", onOffline);
    codex.off("online", onOnline);
    codex.off("sleeping", onSleeping);
  };
  subscriptionId = sseSubscriptions.register({
    scope: sseScope,
    sessionId: req.authSession?.id ?? null,
    close: () => {
      cleanup();
      endIfResponseStarted(res);
    }
  });
  req.on("close", cleanup);
  res.on("close", cleanup);
}

const DEVIN_NOTIFY_ALLOWLIST = new Set([
  "session/cancel"
]);

async function devinRpc(req, res) {
  try {
    const payload = await readJson(req, 2 * 1024 * 1024);
    const method = payload?.method;
    const params = payload?.params ?? {};

    const check = validateDevinRpcRequest(method, params);
    if (!check.ok) {
      json(res, 400, { error: check.error });
      return;
    }

    const result = await devin.request(
      method,
      params,
      method === "session/prompt" ? { timeoutMs: 180000 } :
      method === "session/list" ? { timeoutMs: 90000 } : {}
    );
    const { value: sanitizedResult } = sanitizeInlineImages(result);
    const { truncated } = enforcePayloadSizeLimit(redactJsonSecrets({ result: sanitizedResult }), {
      maxBytes: DEFAULT_HISTORY_PAYLOAD_MAX_BYTES,
      label: "codex.rpc.result"
    });
    if (truncated) {
      json(res, 502, { error: "Codex RPC response exceeded size limit" });
      return;
    }
    json(res, 200, { result: sanitizedResult });
  } catch (error) {
    const rawMessage = errorMessage(error);
    const message = rpcErrorMessage(error, { secrets: REDACTED_SECRETS, homeDir: HOME_DIR });
    const status = Number(error?.status || (rawMessage === "Request body too large" ? 413 : 502));
    const code = launchCode(error);
    json(res, status, {
      error: message,
      ...(code ? { code } : {})
    });
  }
}

async function devinNotify(req, res) {
  try {
    const payload = await readJson(req, 2 * 1024 * 1024);
    const method = payload?.method;
    const params = payload?.params ?? {};

    if (typeof method !== "string" || !DEVIN_NOTIFY_ALLOWLIST.has(method)) {
      json(res, 400, { error: "Devin notification method is not allowed" });
      return;
    }

    if (!params || typeof params !== "object" || Array.isArray(params)) {
      json(res, 400, { error: "Devin notification params must be an object" });
      return;
    }

    if (method === "session/cancel") {
      const sessionId = String(params.sessionId || "");
      if (!sessionId) {
        json(res, 400, { error: "Devin session/cancel requires sessionId" });
        return;
      }
      await devin.cancel(sessionId);
    } else {
      await devin.notify(method, params);
    }
    json(res, 200, { ok: true });
  } catch (error) {
    const message = errorMessage(error);
    const status = Number(error?.status || (message === "Request body too large" ? 413 : 502));
    const code = launchCode(error);
    json(res, status, {
      error: message,
      ...(code ? { code } : {})
    });
  }
}

async function devinPermissionDecision(req, res) {
  try {
    const payload = await readJson(req, 4096);
    const { requestId, sessionId, decision } = payload || {};
    if (typeof requestId !== "string" || typeof sessionId !== "string" ||
        !["allow_once", "deny"].includes(decision) ||
        requestId.length > 128 || sessionId.length > 512) {
      json(res, 400, { error: "Invalid Devin permission response" });
      return;
    }
    const resolved = devin.resolvePermission({ requestId, sessionId, decision });
    json(res, resolved ? 200 : 409, resolved ? { ok: true } : { error: "Permission request expired or not found" });
  } catch (error) {
    json(res, error?.message === "Request body too large" ? 413 : 400,
      { error: "Invalid Devin permission response" });
  }
}

async function devinEvents(req, res) {
  const health = await devin.health();
  if (!health.online) {
    json(res, 503, health);
    return;
  }

  if (endIfResponseStarted(res)) return;
  res.writeHead(200, {
    ...PROXY_SECURITY_HEADERS,
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    "connection": "keep-alive",
    "x-accel-buffering": "no"
  });

  const send = (event, data) => {
    if (res.writableEnded || res.destroyed) return;
    const { value: sanitizedData } = sanitizeInlineImages(data);
    const { serialized } = enforcePayloadSizeLimit(redactJsonSecrets(sanitizedData), {
      maxBytes: DEFAULT_SSE_EVENT_MAX_BYTES,
      label: "codex.sse.event"
    });
    res.write(`event: ${redactText(event)}\n`);
    res.write(`data: ${serialized}\n\n`);
  };

  const onNotification = event => send("notification", event);
  const onClientRequest = event => send("client-request", event);
  const onPermissionRequest = event => send("permission-request", event);
  const onPermissionResolved = event => send("permission-resolved", event);
  const onOffline = event => send("offline", event);
  const onOnline = event => send("online", event);
  const onSleeping = event => send("sleeping", event);

  devin.on("notification", onNotification);
  devin.on("client-request", onClientRequest);
  devin.on("permission-request", onPermissionRequest);
  devin.on("permission-resolved", onPermissionResolved);
  devin.on("offline", onOffline);
  devin.on("online", onOnline);
  devin.on("sleeping", onSleeping);

  send("ready", { online: true, sleeping: Boolean(health.sleeping) });
  for (const request of devin.pendingPermissionRequests()) send("permission-request", request);

  const heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) {
      res.write(": heartbeat\n\n");
    }
  }, 20000);

  const cleanup = () => {
    clearInterval(heartbeat);
    devin.off("notification", onNotification);
    devin.off("client-request", onClientRequest);
    devin.off("permission-request", onPermissionRequest);
    devin.off("permission-resolved", onPermissionResolved);
    devin.off("offline", onOffline);
    devin.off("online", onOnline);
    devin.off("sleeping", onSleeping);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

function multiApiErrorStatus(error) {
  const message = errorMessage(error);
  const upstreamStatus = Number(error?.status);
  return error?.name === "TimeoutError" ? 504 :
    Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus < 600
      ? upstreamStatus
      : message === "Request body too large" ? 413 : 400;
}

function parseSecretProvider(reference) {
  const match = String(reference || "").match(/^secret:\/\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/);
  if (!match) throw Object.assign(new Error("Vault Secret reference is invalid"), { status: 400 });
  return match[1];
}

async function requireVaultProviderDevice(req) {
  const device = await systemFeatures.authenticate(req);
  if (!device?.id) throw Object.assign(new Error("Trusted device required"), { status: 401 });
  return device;
}

async function authorizeVaultProviderReference(req, { secretRef, projectId, presetId = "custom", baseUrl, protocol } = {}, { resolveValue = false } = {}) {
  await requireVaultProviderDevice(req);
  if (typeof projectId !== "string" || !projectId) {
    throw Object.assign(new Error("A registered project is required for a Vault Secret"), { status: 400 });
  }
  let project;
  try {
    project = await getProjectById(projectId);
  } catch {
    throw Object.assign(new Error("Vault Secret project is unavailable"), { status: 400 });
  }
  const secretProvider = parseSecretProvider(secretRef);
  try {
    assertVaultProviderDestination({ presetId, baseUrl, protocol, secretProvider });
  } catch (error) {
    throw Object.assign(error, { status: 403 });
  }
  const metadata = (await secretStore.list()).find(item => item.reference === secretRef);
  if (!metadata || !metadata.projectIds.includes(project.id)) {
    throw Object.assign(new Error("Vault Secret is unavailable for this project"), { status: 403 });
  }
  if (!resolveValue) return { project, metadata };
  const value = await secretStore.resolve(secretRef, { projectId: project.id, provider: secretProvider });
  return { project, metadata, value };
}

async function multiApiProviderList(res) {
  const providers = await multiApiStore.listResolved();
  json(res, 200, { providers: publicMultiApiProviders(providers) });
}

async function multiApiProviderSave(req, res) {
  let requestApiKey = "";
  try {
    const payload = await readJson(req, 256 * 1024);
    requestApiKey = String(payload?.apiKey || "").trim();
    const currentProviders = await multiApiStore.listResolved();
    const existing = currentProviders.find(item => item.id === payload.id);
    if (payload.secretRef || payload.credentialMode === "vault" || existing?.secretRef) {
      await authorizeVaultProviderReference(req, {
        secretRef: payload.secretRef || existing?.secretRef,
        projectId: payload.projectId || existing?.projectId,
        presetId: payload.presetId || existing?.presetId,
        baseUrl: payload.baseUrl || existing?.baseUrl,
        protocol: payload.protocol || existing?.protocol
      });
    }
    const provider = await multiApiStore.upsert(payload);
    json(res, 200, { provider });
  } catch (error) {
    const message = errorMessage(error);
    json(res, multiApiErrorStatus(error), {
      error: requestApiKey ? redactSecretsInText(message, [requestApiKey]) : message
    });
  }
}

async function multiApiProviderDelete(req, providerId, res) {
  try {
    const existing = (await multiApiStore.listResolved()).find(item => item.id === providerId);
    if (existing?.secretRef) {
      await requireVaultProviderDevice(req);
    }
    json(res, 200, await multiApiStore.remove(providerId));
  } catch (error) {
    json(res, multiApiErrorStatus(error), { error: errorMessage(error) });
  }
}

async function migrateMultiApiProviderToVault(req, providerId, res) {
  let createdReference = "";
  let migrationClaimed = false;
  let providerApiKey = "";
  try {
    await requireVaultProviderDevice(req);
    const payload = await readJson(req, 64 * 1024);
    if (payload.confirm !== true) {
      throw Object.assign(new Error("Explicit confirmation is required to move this API key into the Vault"), { status: 400 });
    }
    if (multiApiVaultMigrations.has(providerId)) {
      throw Object.assign(new Error("This provider is already being migrated"), { status: 409 });
    }
    multiApiVaultMigrations.add(providerId);
    migrationClaimed = true;
    const project = await getProjectById(String(payload.projectId || ""));
    const status = await secretStore.status();
    if (!status.initialized || !status.unlocked) {
      throw Object.assign(new Error("Initialize and unlock API Vault before migrating provider keys"), { status: 409 });
    }

    const providers = await multiApiStore.listResolved();
    const provider = providers.find(item => item.id === providerId);
    if (!provider) throw Object.assign(new Error("Provider not found"), { status: 404 });
    providerApiKey = String(provider.apiKey || "");
    if (provider.source !== "file" || !provider.apiKey || provider.secretRef) {
      throw Object.assign(new Error("Only editable file-backed API key providers can be migrated"), { status: 409 });
    }
    const presetId = provider.presetId || "custom";
    const name = `api-chat-${createHash("sha256").update(provider.id).digest("hex").slice(0, 24)}`;
    const secretRef = `secret://${presetId}/${name}`;
    try {
      assertVaultProviderDestination({
        presetId,
        secretProvider: presetId,
        baseUrl: provider.baseUrl,
        protocol: provider.protocol
      });
    } catch {
      throw Object.assign(new Error("This provider must use a verified preset endpoint before its key can be migrated"), { status: 409 });
    }
    if ((await secretStore.list()).some(item => item.reference === secretRef)) {
      throw Object.assign(new Error("A Vault entry already exists for this provider; select or review it in API Vault"), { status: 409 });
    }

    await secretStore.set({
      provider: presetId,
      name,
      value: provider.apiKey,
      purpose: `Migrated API Chat provider: ${provider.name}`,
      projectIds: [project.id]
    });
    createdReference = secretRef;
    const migrated = await multiApiStore.upsert({
      ...provider,
      apiKey: "",
      credentialMode: "vault",
      secretRef,
      projectId: project.id
    });
    json(res, 200, { provider: migrated, migrated: true });
  } catch (error) {
    if (createdReference) await secretStore.remove(createdReference).catch(() => {});
    const message = errorMessage(error);
    json(res, multiApiErrorStatus(error), {
      error: providerApiKey ? redactSecretsInText(message, [providerApiKey]) : message
    });
  } finally {
    if (migrationClaimed) multiApiVaultMigrations.delete(providerId);
  }
}

async function multiApiProviderTest(req, res) {
  const secrets = new Set();
  const mask = value => secrets.size > 0 ? redactSecretsInText(value, [...secrets]) : value;
  try {
    const payload = await readJson(req, 256 * 1024);
    if (typeof payload?.apiKey === "string" && payload.apiKey) {
      secrets.add(payload.apiKey);
      if (payload.apiKey.trim()) secrets.add(payload.apiKey.trim());
    }
    if (payload.secretRef) {
      const resolved = await authorizeVaultProviderReference(req, payload, { resolveValue: true });
      if (resolved.value) secrets.add(resolved.value);
      const result = await testMultiApiProvider({ ...payload, apiKey: resolved.value, secretRef: "", projectId: "" });
      json(res, 200, {
        ...result,
        models: result.models.map(mask)
      });
      return;
    }
    const result = await testMultiApiProvider(payload);
    json(res, 200, {
      ...result,
      models: result.models.map(mask)
    });
  } catch (error) {
    json(res, multiApiErrorStatus(error), { error: mask(errorMessage(error)) });
  }
}

async function multiApiAttachmentUpload(req, res) {
  const principal = attachmentPrincipalForRequest(req);
  const slot = uploadConcurrencyLimiter.acquire(principal);
  if (!slot.allowed) {
    res.setHeader("retry-after", String(slot.retryAfterSec || 1));
    json(res, slot.status || 429, { error: slot.error, code: slot.code });
    return;
  }

  let reservation = null;
  let savedAttachmentId = "";
  try {
    const mime = String(req.headers["content-type"] || "").split(";", 1)[0].trim();
    const encodedName = String(req.headers["x-devmoter-file-name"] || "image");
    let name = "image";
    try { name = decodeURIComponent(encodedName); } catch { name = encodedName; }
    const attachment = await multiApiAttachments.saveFromStream({ name, mime, readable: req });
    savedAttachmentId = attachment.id;
    reservation = await multiApiAttachmentQuota.reserve({ principal, bytes: attachment.size });
    multiApiAttachmentQuota.commit(reservation, {
      id: attachment.id,
      name: attachment.name,
      type: attachment.mime,
      size: attachment.size,
      principal
    });
    reservation = null;
    savedAttachmentId = "";
    json(res, 200, { attachment });
  } catch (error) {
    if (reservation) multiApiAttachmentQuota.abort(reservation);
    if (savedAttachmentId) await multiApiAttachments.remove(savedAttachmentId).catch(() => {});
    if (error?.retryAfterSec) res.setHeader("retry-after", String(error.retryAfterSec));
    json(res, multiApiErrorStatus(error), {
      error: errorMessage(error),
      ...(error?.code ? { code: error.code } : {})
    });
  } finally {
    slot.release();
  }
}

async function multiApiAttachmentDelete(attachmentId, res) {
  try {
    const result = await multiApiAttachments.remove(attachmentId);
    await multiApiAttachmentQuota.remove(attachmentId);
    json(res, 200, result);
  } catch (error) {
    json(res, multiApiErrorStatus(error), { error: errorMessage(error) });
  }
}

async function multiApiChat(req, res) {
  // Stop in API Chat aborts the browser request; stop the provider call too.
  const upstreamAbort = new AbortController();
  const abortUpstream = () => { if (!res.writableEnded) upstreamAbort.abort(); };
  req.on("aborted", abortUpstream);
  res.on("close", abortUpstream);
  const secrets = new Set();
  const mask = value => secrets.size > 0 ? redactSecretsInText(value, [...secrets]) : value;
  try {
    const payload = await readJson(req, 1024 * 1024);
    let providers = await multiApiStore.listResolved();
    for (const provider of providers) {
      if (provider?.apiKey) secrets.add(provider.apiKey);
    }
    const selectedProvider = providers.find(item => item.id === String(payload?.providerId || ""));
    if (selectedProvider?.secretRef) {
      if (!payload.projectId || payload.projectId !== selectedProvider.projectId) {
        throw Object.assign(new Error("Select the project bound to this Vault-backed provider"), { status: 403 });
      }
      const resolved = await authorizeVaultProviderReference(req, {
        secretRef: selectedProvider.secretRef,
        projectId: payload.projectId,
        presetId: selectedProvider.presetId,
        baseUrl: selectedProvider.baseUrl,
        protocol: selectedProvider.protocol
      }, { resolveValue: true });
      if (resolved.value) secrets.add(resolved.value);
      providers = providers.map(provider => provider.id === selectedProvider.id
        ? { ...provider, apiKey: resolved.value, secretRef: "" }
        : provider);
    }
    const result = await runMultiApiChat(providers, payload, fetch, { attachmentStore: multiApiAttachments, signal: upstreamAbort.signal });
    json(res, 200, secrets.size > 0
      ? { ...result, message: { ...result.message, content: mask(result.message.content) } }
      : result);
  } catch (error) {
    json(res, multiApiErrorStatus(error), { error: mask(errorMessage(error)) });
  }
}

async function devWorkflowAction(req, res, handler) {
  try {
    const payload = await readJson(req);
    json(res, 200, await handler(payload));
  } catch (error) {
    json(res, 400, {
      error: errorMessage(error)
    });
  }
}

async function serveLoginAsset(req, res, pathname) {
  const file = LOGIN_ASSETS.get(pathname);
  let data;
  try {
    data = await readFile(file);
  } catch {
    json(res, 404, { error: "Login page is missing" });
    return;
  }
  res.writeHead(200, {
    ...staticSecurityHeaders(MIME[extname(file)] || "application/octet-stream"),
    "cache-control": "no-store"
  });
  res.end(req.method === "HEAD" ? undefined : data);
}

async function serveStatic(req, res, { allowSpaFallback = true } = {}) {
  const result = await readDistStaticFile(DIST, req.url, {
    publicPaths: PUBLIC_STATIC_PATHS,
    mimeTypes: MIME,
    allowSpaFallback
  });
  if (result.status !== 200) {
    json(res, result.status, { error: result.error });
    return;
  }
  res.writeHead(200, staticSecurityHeaders(result.contentType));
  res.end(req.method === "HEAD" ? undefined : result.data);
}

// PWA metadata a browser must fetch without a login (the login page itself is
// LOGIN_ASSETS, served from public/). Browsers request the web app manifest
// without credentials, so anything behind auth would come back as the login
// redirect. Exact paths only; nothing else under dist/ is reachable without auth.
const PUBLIC_STATIC_PATHS = new Set([
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png",
  "/apple-touch-icon.png",
  "/sw.js"
]);

const fastSsoConfig = oidcConfigFromEnv("fast", process.env);
const fastSsoRp = fastSsoConfig ? createOidcRelyingParty(fastSsoConfig) : null;

const server = http.createServer(async (req, res) => {
  applyBaselineSecurityHeaders(req, res, { publicOrigin: DEVMOTER_PUBLIC_ORIGIN });
  try {
    const hostCheck = validateRequestHost(req);
    if (!hostCheck.ok) {
      json(res, hostCheck.status, { error: hostCheck.error });
      return;
    }
    const url = new URL(req.url, "http://localhost");
    // URL parsing can erase dot segments. Validate the original request target
    // before dispatching to either an OpenCode adapter or any other route.
    const openCodeTarget = req.url.startsWith(OPENCODE_PROXY_PREFIX) || url.pathname.startsWith(OPENCODE_PROXY_PREFIX)
      ? buildOpenCodeUpstreamTarget(req.url, req.method)
      : null;
    if (openCodeTarget?.error) {
      json(res, 400, { error: openCodeTarget.error });
      return;
    }

    // Authenticated by a short-lived agent token (not the owner password or a device), host-local only.
    if (url.pathname === BROWSER_AGENT_PATH || url.pathname.startsWith(BROWSER_AGENT_PATH + "/")) {
      await handleBrowserAgentRequest(req, res, url, {
        manager: advancedApi.remoteBrowser,
        tokens: browserAgentTokens,
        audit: browserAudit,
        decide: input => workspaceControl.policy.decide(input)
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/control/events/github") {
      await githubWebhookRoute(req, res);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && LOGIN_ASSETS.has(url.pathname)) {
      await serveLoginAsset(req, res, url.pathname);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && PUBLIC_STATIC_PATHS.has(url.pathname)) {
      res.setHeader("cache-control", "no-store");
      await serveStatic(req, res, { allowSpaFallback: false });
      return;
    }

    req.basicAuthStatus = "missing";
    const authorization = req.headers.authorization;
    if (authorization) {
      const credentials = parseBasicAuthorization(authorization);
      const basic = await basicAuthGuard.verify(req, credentials?.username ?? null, credentials?.password ?? null);
      req.basicAuthStatus = basic.status;
    }


    if (await mobileLogin(req, res, url)) return;

    if (
      url.pathname.startsWith("/api/auth/") &&
      !url.pathname.startsWith("/api/auth/passkey/")
    ) {
      // Recovery and the GitHub link that follows it happen on the PC itself, so they are checked
      // against the loopback page they were sent from. Microsoft needs the public callback origin.
      const localAuthRequest = systemFeatures.isLocalBootstrapRequest(req) && !url.pathname.startsWith("/api/auth/microsoft/");
      if (!requireSameOriginMutation(req, res, localAuthRequest ? "" : DEVMOTER_PUBLIC_ORIGIN)) return;
      if (await externalAuthRoute(req, res, url)) return;
    }

    if (url.pathname.startsWith("/api/auth/passkey/") && !requireSameOriginMutation(req, res, DEVMOTER_PUBLIC_ORIGIN)) return;

    const publicPasskeyLogin = ["/api/auth/passkey/status", "/api/auth/passkey/login/options", "/api/auth/passkey/login/verify", "/api/auth/passkey/logout"].includes(url.pathname);
    if (publicPasskeyLogin) {
      if (!requireSameOriginMutation(req, res, DEVMOTER_PUBLIC_ORIGIN)) return;
      await passkeyRoute(req, res, url); return;
    }

    if (fastSsoRp && (url.pathname.startsWith("/auth/oidc/") || url.pathname === "/v1/oidc" || url.pathname.startsWith("/v1/oidc/"))) {
      const ssoRoute = await fastSsoRp.handleRequest(req, res, url);
      if (ssoRoute.handled) return;
    }

    const basicAuthenticated = req.basicAuthStatus === "ok";
    const ownerSession = await externalAuth.session(req);
    if (ownerSession) req.devmoterOwnerSession = ownerSession;
    let ssoSession = null;
    if (fastSsoRp && !basicAuthenticated && !ownerSession) {
      const ssoCheck = await fastSsoRp.handleRequest(req, res, url, {
        skipPaths: ["/v1/health", "/v1/readiness"],
      });
      if (ssoCheck.handled) return;
      ssoSession = ssoCheck.session;
      if (ssoSession) req.devmoterSsoSession = ssoSession;
    }
    if (req.basicAuthStatus === "locked" && !ownerSession && !ssoSession) {
      res.writeHead(429, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "1" });
      res.end(JSON.stringify({ error: "Too many authentication attempts. Try again later." }));
      return;
    }
    if (!basicAuthenticated && !ownerSession && !ssoSession) {
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        !url.pathname.startsWith("/api/")
      ) {
        res.writeHead(302, {
          "location": "/login.html",
          "cache-control": "no-store"
        });
        res.end();
      } else {
        json(res, 401, { error: "Authentication required", login: "/login.html" });
      }
      return;
    }

    if (!requireSameOriginMutation(req, res, DEVMOTER_PUBLIC_ORIGIN)) return;

    if (await passkeyRoute(req, res, url)) return;

    const level = accessLevel(url.pathname, req.method);
    // Paired devices and HOME sessions have already been revalidated by externalAuth.
    const isCliModeMutation = req.method !== "GET" && req.method !== "HEAD" && /^\/api\/system\/cli-mode(?:\/|$)/.test(url.pathname);
    if (((level === 2 && /^\/api\/(browser|codex|devin|antigravity|integrations\/antigravity|workspace-control|session-control)(?:\/|$)/.test(url.pathname)) || isCliModeMutation)
        && !["paired-device", "home-mfa", "home-passkey", "passkey"].includes(ownerSession?.assurance)
        && !await systemFeatures.authenticate(req, { optional: true })) {
      json(res, 403, { error: "device-required", message: "この端末を登録してから操作してください。" });
      return;
    }
    const denied = checkWorkspaceAccess(level, req.method, url.pathname, ownerSession);
    if (denied) {
      json(res, 403, { error: denied, message: "パスキーで本人確認してから再度操作してください。" });
      return;
    }
    if (
      PASSKEY_REQUIRED &&
      !(level === 1 && ownerSession && !basicAuthenticated) &&
      url.pathname.startsWith("/api/") &&
      url.pathname !== "/api/health"
    ) {
      if (await stepUpRequired(req, ownerSession)) {
        json(res, 401, { error: "Passkey authentication required" });
        return;
      }
    }

    if (url.pathname.startsWith("/api/office/")) {
      try {
        const device = await systemFeatures.authenticate(req, { optional: true });
        if (req.headers["x-devmoter-device-token"] && !device) throw Object.assign(new Error("Invalid or revoked device token"), { status: 403 });
        const identity = { req, session: basicAuthenticated ? null : ownerSession, deviceId: device?.id || null, ...await externalAuth.ownerScope(DEVMOTER_AUTH_USERNAME) };
        const path = url.pathname;
        if (path === "/api/office/documents" && req.method === "GET") { json(res, 200, await officeStore.list()); return; }
        if (path === "/api/office/documents" && req.method === "POST") {
          const payload = await readJson(req, OFFICE_LIMITS.uploadBytes * 1.4 + 1024);
          if (payload.blank === true) json(res, 201, await officeStore.blank(payload.name, payload.format));
          else {
            if (typeof payload.base64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(payload.base64)) throw new Error("ファイルのデータが不正です。");
            json(res, 201, await officeStore.create(payload.name, Buffer.from(payload.base64, "base64")));
          }
          return;
        }
        const docMatch = path.match(/^\/api\/office\/documents\/([a-f0-9-]{36})(\/download)?$/);
        if (docMatch && req.method === "GET") {
          if (docMatch[2]) {
            const { meta, bytes } = await officeStore.download(docMatch[1], url.searchParams.get("revision"));
            const OFFICE_DOWNLOAD_MIME = { docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", pdf: "application/pdf", excel: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
            res.writeHead(200, { "content-type": OFFICE_DOWNLOAD_MIME[meta.format] || "application/octet-stream", "content-disposition": `attachment; filename="document"; filename*=UTF-8''${encodeURIComponent(meta.name)}`, "cache-control": "no-store", "x-content-type-options": "nosniff" }); res.end(bytes);
          } else json(res, 200, await officeStore.open(docMatch[1]));
          return;
        }
        if (docMatch && !docMatch[2] && req.method === "PATCH") { const payload = await readJson(req, 4 * 1024 * 1024); json(res, 200, payload.ops !== undefined ? await officeStore.saveOps(docMatch[1], payload.revision, payload.ops) : Array.isArray(payload.cells) ? await officeStore.saveCells(docMatch[1], payload.revision, payload.cells) : await officeStore.save(docMatch[1], payload.revision, payload.blocks)); return; }
        if (docMatch && !docMatch[2] && req.method === "DELETE") { json(res, 200, await officeStore.remove(docMatch[1])); return; }
        const renameMatch = path.match(/^\/api\/office\/documents\/([a-f0-9-]{36})\/rename$/);
        if (renameMatch && req.method === "POST") { const payload = await readJson(req, 2000); json(res, 200, await officeStore.rename(renameMatch[1], payload.name)); return; }
        const restoreMatch = path.match(/^\/api\/office\/documents\/([a-f0-9-]{36})\/restore$/);
        if (restoreMatch && req.method === "POST") { const payload = await readJson(req, 1000); json(res, 200, await officeStore.restore(restoreMatch[1], payload.revision, payload.target)); return; }
        const pdfOpMatch = path.match(/^\/api\/office\/documents\/([a-f0-9-]{36})\/pdf-op$/);
        if (pdfOpMatch && req.method === "POST") { const payload = await readJson(req, 512 * 1024); json(res, 200, await officeStore.pdfOp(pdfOpMatch[1], payload.revision, payload.op)); return; }
        if (path === "/api/office/ai/runs" && req.method === "POST") { json(res, 202, await officeAi.start(await readJson(req, 8000), identity)); return; }
        if (path === "/api/office/ai/ask" && req.method === "POST") { json(res, 202, await officeAi.ask(await readJson(req, 8000), identity)); return; }
        if (path === "/api/office/ai/generate" && req.method === "POST") { json(res, 202, await officeAi.generate(await readJson(req, 8000), identity)); return; }
        const aiMatch = path.match(/^\/api\/office\/ai\/runs\/([a-f0-9-]{36})(\/stop)?$/);
        if (aiMatch && req.method === "GET" && !aiMatch[2]) { json(res, 200, officeAi.get(aiMatch[1], identity)); return; }
        if (aiMatch && req.method === "POST" && aiMatch[2]) { json(res, 200, officeAi.stop(aiMatch[1], identity)); return; }
        json(res, 404, { error: "Unknown Office endpoint" });
      } catch (error) {
        const missing = error?.code === "ENOENT";
        const fsError = missing || typeof error?.syscall === "string" || typeof error?.path === "string";
        const status = missing ? 404 : fsError ? 500 : error.status || 400;
        const message = missing ? "文書が見つかりません。" : fsError ? "文書を処理できませんでした。" : safeText(error.message, REDACTED_SECRETS);
        json(res, status, { error: message });
      }
      return;
    }

    if (url.pathname.startsWith("/api/tools-ai/")) {
      try {
        const device = await systemFeatures.authenticate(req, { optional: true });
        if (req.headers["x-devmoter-device-token"] && !device) throw Object.assign(new Error("Invalid or revoked device token"), { status: 403 });
        const identity = { req, session: basicAuthenticated ? null : ownerSession, deviceId: device?.id || null,
          ...await externalAuth.ownerScope(DEVMOTER_AUTH_USERNAME) };
        if (req.method === "GET" && url.pathname === "/api/tools-ai/context") {
          const projects = await readProjectRegistry();
          const selectedId = url.searchParams.get("projectId");
          const project = selectedId ? await getProjectById(selectedId) : null;
          json(res, 200, { projects, providers: publicMultiApiProviders(await multiApiStore.listResolved()),
            hostId: (await hostRuntime.info()).id, backend: "tools-ai-read", catalogVersion: CATALOG_VERSION,
            plannerCancellationCapability: PLANNER_CANCELLATION,
            catalog: catalogFor({ project, permissions: ["project-read", "host-observation"] }) });
          return;
        }
        if (req.method === "POST" && url.pathname === "/api/tools-ai/runs") {
          json(res, 202, await toolsAiService.start(await readJson(req, 12_000), identity)); return;
        }
        const requestMatch = url.pathname.match(/^\/api\/tools-ai\/requests\/([a-zA-Z0-9_-]{8,100})$/);
        if (requestMatch && req.method === "GET") { json(res, 200, await toolsAiService.findRequest(requestMatch[1], identity)); return; }
        const match = url.pathname.match(/^\/api\/tools-ai\/runs\/([a-f0-9-]{36})(\/stop)?$/);
        if (match && req.method === "GET" && !match[2]) { json(res, 200, await toolsAiService.get(match[1], identity)); return; }
        if (match && req.method === "POST" && match[2]) { json(res, 200, await toolsAiService.stop(match[1], identity)); return; }
        json(res, 404, { error: "Unknown Tools AI endpoint" });
      } catch (error) {
        json(res, error.status || 400, { error: safeText(error.message, REDACTED_SECRETS), ...(error.runId ? { runId: error.runId, outcome: error.outcome } : {}) });
      }
      return;
    }

    if (url.pathname === "/api/setup/status") {
      if (req.method !== "GET") {
        json(res, 405, { error: "Method not allowed" });
        return;
      }
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackHost(req.headers.host)) {
        json(res, 403, { error: "Setup status is available only from localhost" });
        return;
      }
      json(res, 200, await createSetupStatus());
      return;
    }

    if (url.pathname === "/api/setup/plan") {
      if (req.method !== "POST") {
        json(res, 405, { error: "Method not allowed" });
        return;
      }
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackHost(req.headers.host)) {
        json(res, 403, { error: "Setup planning is available only from localhost" });
        return;
      }
      const contentType = String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        json(res, 415, { error: "Expected a JSON plan request" });
        return;
      }
      let payload;
      try {
        payload = await readJson(req, 16 * 1024);
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === "Request body too large";
        json(res, tooLarge ? 413 : 400, { error: tooLarge ? "Plan request is too large" : "Invalid plan request" });
        return;
      }
      try {
        json(res, 200, await previewInstallPlan(payload));
      } catch (error) {
        if (!(error instanceof SetupPlanError)) throw error;
        const messages = {
          invalid_request: "Invalid plan request.",
          invalid_selections: "Selections must contain between one and six tools.",
          invalid_selection: "Each selection must contain only a tool ID and action.",
          unknown_tool: "Unknown setup tool.",
          unknown_action: "Unknown setup action.",
          duplicate_tool: "A tool may be selected only once.",
          unsupported_tool: "This tool cannot be installed on the detected platform.",
          machine_state_unavailable: "Machine setup state is unavailable. Rescan and try again."
        };
        const errorCode = Object.hasOwn(messages, error.code) ? error.code : "invalid_request";
        json(res, error.status, { error: messages[errorCode], code: errorCode });
      }
      return;
    }

    if (url.pathname === "/api/setup/execute") {
      if (req.method !== "POST") {
        json(res, 405, { error: "Method not allowed" });
        return;
      }
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackHost(req.headers.host)) {
        json(res, 403, { error: "Setup execution is available only from localhost" });
        return;
      }
      const contentType = String(req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
      if (contentType !== "application/json") {
        json(res, 415, { error: "Expected a JSON execution request" });
        return;
      }
      let payload;
      try {
        payload = await readJson(req, 8 * 1024);
      } catch (error) {
        const tooLarge = error instanceof Error && error.message === "Request body too large";
        json(res, tooLarge ? 413 : 400, { error: tooLarge ? "Execution request is too large" : "Invalid execution request" });
        return;
      }
      try {
        json(res, 200, await executeInstallPlan(payload));
      } catch (error) {
        if (!(error instanceof SetupPlanError)) throw error;
        const messages = {
          invalid_execute_request: "Execution accepts only a plan ID and confirmed tool actions.",
          invalid_plan: "Invalid install plan.",
          invalid_confirmation: "Confirmation does not match the selected plan.",
          stale_plan: "This plan expired or changed. Rescan and review a new plan.",
          confirmation_required: "Explicit confirmation is required for every install action.",
          unsupported_action: "This install action is not supported by the local executor.",
          execution_in_progress: "This install plan is already executing."
        };
        const errorCode = Object.hasOwn(messages, error.code) ? error.code : "invalid_execute_request";
        json(res, error.status, { error: messages[errorCode], code: errorCode });
      }
      return;
    }

    if (url.pathname === "/api/workspace-control" || url.pathname.startsWith("/api/workspace-control/")) {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !claimOperation(req, res, `${req.method}:${url.pathname}`)
      ) return;
      if (await handleWorkspaceControlRequest(req, res, url, workspaceControl, {
        authenticateDevice: request => systemFeatures.authenticate(request)
      })) return;
    }

    if (url.pathname === "/api/browser" || url.pathname.startsWith("/api/browser/")) {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !claimOperation(req, res, `${req.method}:${url.pathname}`)
      ) return;
      if (await handleBrowserApiRequest(req, res, url, advancedApi.remoteBrowser, {
        tickets: browserSocketTickets,
        authenticateDevice: request => systemFeatures.authenticate(request),
        agentTokens: browserAgentTokens,
        audit: browserAudit,
        resolveProject: id => getProjectById(id),
        mcpClientConfig: browserMcpClientConfig({ baseUrl: BROWSER_AGENT_BASE_URL, cliPath: BROWSER_MCP_CLI })
      })) return;
    }

    if (await controlRoute(req, res, url)) return;
    if (await automationApi.handle(req, res, url)) return;

    if (req.method === "GET" && url.pathname === "/api/llm/presets") {
      json(res, 200, { presets: MULTI_API_PRESETS });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/llm/providers") {
      await multiApiProviderList(res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/llm/providers") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await multiApiProviderSave(req, res);
      return;
    }

    const providerMigrationMatch = url.pathname.match(/^\/api\/llm\/providers\/([^/]+)\/migrate-to-vault$/);
    if (req.method === "POST" && providerMigrationMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await migrateMultiApiProviderToVault(req, decodeURIComponent(providerMigrationMatch[1]), res);
      return;
    }

    const llmProviderMatch = url.pathname.match(/^\/api\/llm\/providers\/([^/]+)$/);
    if (req.method === "DELETE" && llmProviderMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await multiApiProviderDelete(req, decodeURIComponent(llmProviderMatch[1]), res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/llm/test") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await multiApiProviderTest(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/llm/attachments") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await multiApiAttachmentUpload(req, res);
      return;
    }

    const llmAttachmentMatch = url.pathname.match(/^\/api\/llm\/attachments\/([^/]+)$/);
    if (req.method === "DELETE" && llmAttachmentMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await multiApiAttachmentDelete(decodeURIComponent(llmAttachmentMatch[1]), res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/llm/chat") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await multiApiChat(req, res);
      return;
    }

    const advancedCandidate =
      url.pathname.startsWith("/api/advanced/") ||
      url.pathname.startsWith("/api/attachments/") ||
      /^\/api\/projects\/[^/]+\/(?:preview|files|artifacts|web-preview)$/.test(url.pathname) ||
      /^\/api\/artifacts\/[^/]+\/(?:preview|download)$/.test(url.pathname) ||
      /^\/api\/live-preview\/proxy\//.test(url.pathname);
    if (advancedCandidate) {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !claimOperation(req, res, `${req.method}:${url.pathname}`)
      ) return;
      if (await advancedApi.handle(req, res, url)) return;
    }


    if (req.method === "GET" && url.pathname === "/api/dev/settings") {
      json(res, 200, { settings: await devWorkflows.getSettings() });
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/dev/settings") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, async payload => ({
        settings: await devWorkflows.updateSettings(payload?.settings ?? payload)
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/dev/session-context") {
      try {
        json(res, 200, await devWorkflows.sessionContext(url.searchParams.get("projectId")));
      } catch (error) {
        json(res, 400, { error: errorMessage(error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/dev/capabilities") {
      try {
        json(res, 200, await devWorkflows.capabilities(url.searchParams.get("projectId")));
      } catch (error) {
        json(res, 400, { error: errorMessage(error) });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/extension/approve") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.approveExtension(payload?.projectId));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/review") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.review(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/review/comment") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.postReviewComment(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/ci") {
      await devWorkflowAction(req, res, payload => devWorkflows.ciStatus(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/verify") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, async payload => {
        const result = await devWorkflows.runVerification(payload?.projectId);
        void userAutomation?.emitHook("verification-complete", {
          projectId: String(payload?.projectId || ""),
          ok: result?.ok === true,
          configured: result?.configured !== false,
          timedOut: result?.timedOut === true
        }).catch(error => {
          console.error("verification-complete hook failed", redactLog(errorMessage(error)));
        });
        return result;
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/repair") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.repair(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/acp/probe") {
      await devWorkflowAction(req, res, payload => devWorkflows.probeAcp(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/mcp/test") {
      await devWorkflowAction(req, res, payload => devWorkflows.testMcpServer(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/dev/mcp") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.saveMcpServer(payload));
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/dev/mcp/enabled") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.setMcpEnabled(payload));
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/api/dev/mcp") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devWorkflowAction(req, res, payload => devWorkflows.removeMcpServer(payload));
      return;
    }

    if (url.pathname === "/api/user-automation" && req.method === "GET") {
      const state = await userAutomation.readState();
      json(res, 200, {
        state,
        policy: userAutomationPolicy,
        runs: userAutomation.listRuns(),
        hookAudit: await userAutomation.readHookAudit()
      });
      return;
    }

    if (url.pathname === "/api/user-automation" && req.method === "PUT") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      const state = await userAutomation.writeState(await readJson(req, 512 * 1024));
      json(res, 200, { state, policy: userAutomationPolicy });
      return;
    }

    if (url.pathname === "/api/user-automation/slash" && req.method === "GET") {
      json(res, 200, {
        commands: await userAutomation.listSlashCommands(),
        precedence: userAutomationPolicy.slashPrecedence
      });
      return;
    }

    if (url.pathname === "/api/user-automation/slash/resolve" && req.method === "POST") {
      const payload = await readJson(req, 64 * 1024);
      json(res, 200, await userAutomation.resolveSlash(payload?.input));
      return;
    }

    if (url.pathname === "/api/user-automation/recipes" && req.method === "GET") {
      json(res, 200, { recipes: await userAutomation.listRecipes(), runs: userAutomation.listRuns() });
      return;
    }

    const recipeRunMatch = url.pathname.match(/^\/api\/user-automation\/recipes\/([^/]+)\/run$/);
    if (recipeRunMatch && req.method === "POST") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      const payload = await readJson(req, 128 * 1024);
      json(res, 202, {
        run: await userAutomation.startRecipe(decodeURIComponent(recipeRunMatch[1]), payload)
      });
      return;
    }

    const automationRunMatch = url.pathname.match(/^\/api\/user-automation\/runs\/([^/]+)$/);
    if (automationRunMatch && req.method === "GET") {
      const run = userAutomation.getRun(decodeURIComponent(automationRunMatch[1]));
      if (!run) json(res, 404, { error: "Recipe run not found" });
      else json(res, 200, { run });
      return;
    }

    const automationCancelMatch = url.pathname.match(/^\/api\/user-automation\/runs\/([^/]+)\/cancel$/);
    if (automationCancelMatch && req.method === "POST") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      json(res, 200, { run: await userAutomation.cancelRecipe(decodeURIComponent(automationCancelMatch[1])) });
      return;
    }

    if (url.pathname.startsWith("/api/workflow/")) {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !claimOperation(req, res, `${req.method}:${url.pathname}`)
      ) return;
      if (await taskWorkflow.handle(req, res, url)) return;
    }

    if (url.pathname.startsWith("/api/session-control")) {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !claimOperation(req, res, `${req.method}:${url.pathname}`)
      ) return;
      if (await sessionControl.handle(req, res, url)) return;
    }

    const allowOwnerDeviceRecovery = () => Boolean(
      ownerSession?.assurance === "passkey" ||
      ownerSession?.assurance === "external" ||
      systemFeatures.isLocalBootstrapRequest(req)
    );

    if (req.method === "GET" && url.pathname === "/api/system/diagnostics") {
      await featureJson(res, () => systemFeatures.diagnostics(req, { ownerRecovery: allowOwnerDeviceRecovery() }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/system/cli-mode") {
      await featureJson(res, () => cliMemoryMode.status());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/system/cli-mode") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await featureJson(res, async () => cliMemoryMode.update(await readJson(req)));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/system/cli-mode/sleep") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await featureJson(res, async () => {
        const body = await readJson(req).catch(() => ({}));
        return cliMemoryMode.sleep({
          backend: body?.backend ? String(body.backend) : null,
          force: body?.force === true
        });
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/host") {
      json(res, 200, await hostRuntime.snapshot());
      return;
    }

    if (url.pathname === "/api/secrets" || url.pathname.startsWith("/api/secrets/")) {
      if (
        req.method !== "GET" &&
        req.method !== "HEAD" &&
        !claimOperation(req, res, `${req.method}:${url.pathname}`)
      ) return;
      if (await secretVaultApi.handle(req, res, url)) return;
    }

    if (url.pathname === "/api/knowledge/notes" || url.pathname.startsWith("/api/knowledge/notes/")) {
      if (await knowledgeApi.handle(req, res, url)) return;
    }

    if (isPromptTemplatePath(url.pathname)) {
      if (await promptTemplateApi.handle(req, res, url)) return;
    }

    if (
      url.pathname.startsWith("/api/agent-runs") ||
      url.pathname.startsWith("/api/agent-fleets")
    ) {
      if (await agentRunApi.handle(req, res, url)) return;
    }

    if (req.method === "POST" && url.pathname === "/api/devices/bootstrap") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req);
        const issued = await systemFeatures.bootstrapDevice(req, payload?.label);
        const { token, device } = issued;
        const { tokenHash: _tokenHash, ...publicDevice } = device;
        jsonWithCookie(
          res,
          201,
          { device: publicDevice },
          deviceSessionCookie(req, token, undefined, {
            publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
            trustedProxies: DEVMOTER_TRUSTED_PROXIES
          })
        );
      } catch (error) {
        json(res, Number(error?.status || 400), { error: errorMessage(error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/devices") {
      await featureJson(res, () => systemFeatures.listDevices(req));
      return;
    }

    const trustedDeviceMatch = url.pathname.match(/^\/api\/devices\/([^/]+)$/);
    if (req.method === "DELETE" && trustedDeviceMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const result = await systemFeatures.revokeDevice(
          req,
          decodeURIComponent(trustedDeviceMatch[1]),
          { allowOwnerRecovery: allowOwnerDeviceRecovery() }
        );
        if (result.revokedCurrentDevice) {
          jsonWithCookie(
            res,
            200,
            result,
            deviceSessionCookie(req, "", 0, {
              publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
              trustedProxies: DEVMOTER_TRUSTED_PROXIES
            })
          );
        } else {
          json(res, 200, result);
        }
      } catch (error) {
        json(res, Number(error?.status || 400), { error: errorMessage(error) });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pairings") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await featureJson(res, () => systemFeatures.createPairing(req, { allowOwnerRecovery: allowOwnerDeviceRecovery() }), 201);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/pairings/claim") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req);
        const issued = await systemFeatures.claimPairing(payload?.code, payload?.label, req);
        const { token, device, approvedByDeviceId } = issued;
        const { tokenHash: _tokenHash, ...publicDevice } = device;
        jsonWithCookie(
          res,
          201,
          { device: publicDevice, approvedByDeviceId },
          deviceSessionCookie(req, token, undefined, {
            publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
            trustedProxies: DEVMOTER_TRUSTED_PROXIES
          })
        );
      } catch (error) {
        json(res, Number(error?.status || 400), { error: errorMessage(error) });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/push/key") {
      await featureJson(res, () => systemFeatures.pushPublicKey());
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/push/subscriptions") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      const payload = await readJson(req);
      await featureJson(res, () => systemFeatures.subscribePush(req, payload), 201);
      return;
    }

    if (req.method === "DELETE" && url.pathname === "/api/push/subscriptions") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      const payload = await readJson(req);
      await featureJson(res, () => systemFeatures.unsubscribePush(req, payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/push/visibility") {
      const payload = await readJson(req);
      await featureJson(res, () => systemFeatures.updateVisibility(req, payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/push/pending") {
      const payload = await readJson(req);
      await featureJson(res, () => systemFeatures.takePendingPush(payload));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/safety/status") {
      json(res, 200, safety.loopDetector.inspect(url.searchParams.get("runId") || "global"));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/safety/command-scan") {
      const payload = await readJson(req);
      json(res, 200, safety.scanCommand(payload?.command));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/safety/guard") {
      const payload = await readJson(req);
      json(res, 200, safety.guard(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/safety/actions") {
      const payload = await readJson(req);
      json(res, 200, safety.loopDetector.record(payload?.runId || "global", {
        action: payload?.action,
        tool: payload?.tool,
        details: payload?.details
      }));
      return;
    }

    const continueMatch = url.pathname.match(/^\/api\/safety\/actions\/([^/]+)\/continue$/);
    if (req.method === "POST" && continueMatch) {
      json(res, 200, safety.loopDetector.continueRun(decodeURIComponent(continueMatch[1])));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/safety/permissions") {
      json(res, 200, { rules: await safety.permissions.list() });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/safety/permissions/match") {
      const payload = await readJson(req);
      json(res, 200, await safety.permissions.match(payload));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/safety/permissions") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req);
        json(res, 201, { rule: await safety.permissions.grant(payload) });
      } catch (error) {
        json(res, 400, { error: errorMessage(error) });
      }
      return;
    }

    const permissionRuleMatch = url.pathname.match(/^\/api\/safety\/permissions\/([^/]+)$/);
    if (req.method === "DELETE" && permissionRuleMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      json(res, 200, { ok: await safety.permissions.revoke(decodeURIComponent(permissionRuleMatch[1])) });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/safety/compact") {
      const payload = await readJson(req, 2 * 1024 * 1024);
      json(res, 200, await safety.compact(payload?.messages, {
        maxItems: payload?.maxItems,
        summarizerModel: payload?.summarizerModel
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/terminal/sessions") {
      await terminal.listSessions(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/terminal/sessions") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await terminal.create(req, res);
      return;
    }

    const terminalClaimMatch = url.pathname.match(/^\/api\/terminal\/sessions\/([a-f0-9]{36})\/claim$/);
    if (req.method === "POST" && terminalClaimMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await terminal.claimSession(req, res, terminalClaimMatch[1]);
      return;
    }

    const terminalMatch = url.pathname.match(/^\/api\/terminal\/sessions\/([^/]+)(?:\/(input|stream|socket-ticket))?$/);
    if (terminalMatch) {
      const terminalId = decodeURIComponent(terminalMatch[1]);
      const terminalAction = terminalMatch[2] || "";
      if (req.method === "GET" && terminalAction === "") {
        await terminal.info(req, res, terminalId);
        return;
      }
      if (req.method === "GET" && terminalAction === "stream") {
        await terminal.stream(req, res, terminalId, url.searchParams.get("after") || 0);
        return;
      }
      if (req.method === "POST" && terminalAction === "input") {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}:${operationId(req)}`)) return;
        await terminal.input(req, res, terminalId);
        return;
      }
      if (req.method === "POST" && terminalAction === "socket-ticket") {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}:${operationId(req)}`)) return;
        await terminal.issueSocketTicket(req, res, terminalId);
        return;
      }
      if (req.method === "DELETE" && terminalAction === "") {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
        await terminal.close(req, res, terminalId);
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/api/projects") {
      await projectsList(res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/github/status") {
      json(res, 200, await githubStatus(HOME_DIR));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/github/repos") {
      json(res, 200, await listGithubRepos(
        HOME_DIR,
        url.searchParams.get("q"),
        url.searchParams.get("page"),
        url.searchParams.get("visibility")
      ));
      return;
    }

    const githubBranchMatch = url.pathname.match(/^\/api\/github\/repos\/([^/]+)\/([^/]+)\/branches$/);
    if (req.method === "GET" && githubBranchMatch) {
      json(res, 200, await listGithubBranches(HOME_DIR, decodeURIComponent(githubBranchMatch[1]), decodeURIComponent(githubBranchMatch[2])));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/github/open") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await githubOpen(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/github/fetch") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await githubFetch(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/projects") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await projectsCreateOrAdd(req, res);
      return;
    }


    const projectGitMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/git\/(status|files|diff)$/);
    if (projectGitMatch && req.method === "GET") {
      const projectId = decodeURIComponent(projectGitMatch[1]);
      const action = projectGitMatch[2];
      if (action === "status") await projectGitStatus(projectId, res);
      else if (action === "files") await projectGitFiles(projectId, url, res);
      else await projectGitDiff(projectId, url, res);
      return;
    }

    const projectIndexMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/index(?:\/(rebuild|status|search))?$/);
    if (projectIndexMatch) {
      const projectId = decodeURIComponent(projectIndexMatch[1]);
      const action = projectIndexMatch[2] || "";
      if (req.method === "POST" && action === "rebuild") {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
        try {
          const payload = await readJson(req);
          json(res, 200, await projectIndex.rebuild(projectId, { exclude: payload?.exclude }));
        } catch (error) {
          json(res, 400, { error: errorMessage(error) });
        }
        return;
      }
      if (req.method === "GET" && action === "status") {
        json(res, 200, await projectIndex.status(projectId));
        return;
      }
      if (req.method === "GET" && action === "search") {
        try {
          json(res, 200, await projectIndex.search(projectId, url.searchParams.get("q") || "", Number(url.searchParams.get("limit") || 30)));
        } catch (error) {
          json(res, 400, { error: errorMessage(error) });
        }
        return;
      }
      if (req.method === "DELETE" && action === "") {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
        json(res, 200, await projectIndex.remove(projectId));
        return;
      }
    }

    const projectMapMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/map$/);
    if (req.method === "GET" && projectMapMatch) {
      try {
        json(res, 200, await projectIndex.repoMap(decodeURIComponent(projectMapMatch[1])));
      } catch (error) {
        json(res, 400, { error: errorMessage(error) });
      }
      return;
    }

    const projectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)(?:\/(docs|file))?$/);
    if (projectMatch) {
      const projectId = decodeURIComponent(projectMatch[1]);
      const action = projectMatch[2] || "";

      if (req.method === "DELETE" && !action) {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
        await projectRemove(projectId, res);
        return;
      }

      if (req.method === "GET" && action === "docs") {
        await projectDocs(projectId, res);
        return;
      }

      if (req.method === "GET" && action === "file") {
        await projectReadFile(projectId, url.searchParams.get("path"), res);
        return;
      }

      if (req.method === "PUT" && action === "file") {
        if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
        await projectWriteFile(projectId, req, res);
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/integrations/status") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        json(res, 200, await listIntegrations());
      } catch {
        json(res, 500, { error: "Integration status unavailable" });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/qwen/chat") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req, 128 * 1024);
        const project = await getProjectById(String(payload?.projectId || ""));
        const resolveModel = async selection => {
          if (selection == null) return null;
          try {
            return resolveQwenModelSelection(selection, await listQwenModels({ cwd: project.path, childEnv: integrationChildEnv("qwen") }));
          } catch (error) {
            const safe = publicQwenModelError(error);
            throw new QwenChatError(safe.error, safe.status, safe.code);
          }
        };
        await handleQwenChatRequest({ res, payload, cwd: project.path, registry: qwenRuns, redact: redactText, resolveModel });
      } catch (error) {
        const safe = publicQwenChatError(error);
        json(res, safe.status, { error: safe.error, code: safe.code });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/qwen/models") {
      try {
        const project = await getProjectById(String(url.searchParams.get("projectId") || ""));
        const listing = await listQwenModels({ cwd: project.path, childEnv: integrationChildEnv("qwen") });
        json(res, 200, { ...publicQwenModelList(listing), presets: publicQwenPresets() });
      } catch (error) {
        const safe = publicQwenModelError(error);
        json(res, safe.status, { error: safe.error, code: safe.code });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/qwen/providers") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      let apiKey = "";
      try {
        const payload = await readJson(req, 16 * 1024);
        apiKey = String(payload?.apiKey || "");
        json(res, 200, await installQwenProvider(payload));
      } catch (error) {
        const safe = publicQwenModelError(error);
        json(res, safe.status, { error: apiKey ? safe.error.split(apiKey).join("[REDACTED]") : safe.error, code: safe.code });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/qwen/chat/cancel") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req, 4 * 1024);
        const runId = String(payload?.runId || "");
        if (!isQwenId(runId)) {
          json(res, 400, { error: "実行IDが不正です" });
          return;
        }
        json(res, 200, { cancelled: qwenRuns.cancel(runId) });
      } catch {
        json(res, 400, { error: "停止できませんでした" });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/antigravity/settings") {
      try {
        await antigravitySettings.ensureLoaded();
        json(res, 200, antigravitySettings.get());
      } catch (error) {
        const status = error instanceof AntigravitySettingsError ? error.status : 500;
        const code = error instanceof AntigravitySettingsError ? error.code : "settings_read_failed";
        json(res, status, { error: redactText(errorMessage(error)), code });
      }
      return;
    }

    if (req.method === "PATCH" && url.pathname === "/api/antigravity/settings") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req, 16 * 1024);
        const updated = await antigravitySettings.update(payload, { admin: true });
        json(res, 200, updated);
      } catch (error) {
        const status = error instanceof AntigravitySettingsError ? error.status : 400;
        const code = error instanceof AntigravitySettingsError ? error.code : "settings_update_failed";
        json(res, status, { error: redactText(errorMessage(error)), code });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/antigravity/health") {
      const health = await antigravity.health();
      json(res, health.installed ? 200 : 503, health);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/antigravity/models") {
      try {
        json(res, 200, { models: await antigravity.models() });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    const antigravityActor = request => request?.user?.id || request?.headers?.["x-devmoter-actor"] || null;

    if (req.method === "GET" && url.pathname === "/api/antigravity/agents") {
      try {
        const result = await antigravity.agents();
        json(res, 200, {
          supported: Boolean(result.supported),
          agents: Array.isArray(result.agents) ? result.agents : [],
          reason: result.reason || null
        });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/antigravity/conversations") {
      try {
        const owner = antigravityActor(req);
        const workspace = url.searchParams.get("workspace") || null;
        json(res, 200, { conversations: await antigravity.conversations({ owner, workspace }) });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    const antigravityConversationMatch = url.pathname.match(/^\/api\/antigravity\/conversations\/([^/]+)$/);
    if (req.method === "DELETE" && antigravityConversationMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const conversationId = decodeURIComponent(antigravityConversationMatch[1]);
        const actor = antigravityActor(req);
        await antigravity.sessionStore.remove(conversationId, actor);
        json(res, 200, { deleted: true, id: conversationId });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    const antigravityTransferMatch = url.pathname.match(/^\/api\/antigravity\/conversations\/([^/]+)\/transfer$/);
    if (req.method === "POST" && antigravityTransferMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const conversationId = decodeURIComponent(antigravityTransferMatch[1]);
        const payload = await readJson(req, 4 * 1024);
        const actor = antigravityActor(req);
        const updated = await antigravity.sessionStore.transferOwnership(conversationId, {
          fromActor: actor,
          toOwner: payload?.toOwner,
          approved: payload?.approved === true
        });
        json(res, 200, { conversation: updated });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }


    if (req.method === "GET" && url.pathname === "/api/antigravity/plugins") {
      try {
        const plugins = await antigravity.plugins();
        const entries = Array.isArray(plugins.entries)
          ? plugins.entries.map(entry => ({
              ...entry,
              name: redactText(entry.name),
              ...(entry.version ? { version: redactText(entry.version) } : {})
            }))
          : plugins.entries;
        json(res, 200, { raw: redactText(plugins.raw), entries });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/antigravity/chat") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req, 128 * 1024);
        const project = await getProjectById(String(payload?.projectId || ""));
        const requestedCwd = payload?.cwd ? String(payload.cwd) : project.path;
        const cwd = await antigravity.resolveCwd(requestedCwd);
        await antigravity.handleChat({ res, payload, cwd, actor: antigravityActor(req) });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/antigravity/chat/cancel") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req, 4 * 1024);
        const runId = String(payload?.runId || "");
        if (!isAntigravityRunId(runId)) {
          json(res, 400, { error: "Antigravity run id is invalid", code: "invalid_run_id" });
          return;
        }
        json(res, 200, { cancelled: antigravity.registry.cancel(runId, { owner: antigravityActor(req) }) });
      } catch (error) {
        const safe = publicAntigravityError(error);
        json(res, safe.status, { error: redactText(safe.error), code: safe.code });
      }
      return;
    }

    const integrationLaunchMatch = url.pathname.match(/^\/api\/integrations\/(antigravity|claude|qwen)\/launch$/);
    if (req.method === "POST" && integrationLaunchMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        const payload = await readJson(req);
        const project = await getProjectById(String(payload?.projectId || ""));
        json(res, 200, await launchIntegration(integrationLaunchMatch[1], project.path));
      } catch (error) {
        const safe = publicIntegrationError(error);
        json(res, safe.status, { error: safe.error });
      }
      return;
    }

    const antigravityRemoteMatch = url.pathname.match(/^\/api\/integrations\/antigravity\/remote\/(start|stop)$/);
    if (req.method === "POST" && antigravityRemoteMatch) {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      try {
        json(res, 200, await antigravityRemoteAction(antigravityRemoteMatch[1]));
      } catch (error) {
        const safe = publicIntegrationError(error);
        json(res, safe.status, { error: safe.error });
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/cli") {
      json(res, 200, { clis: await inspectKnownClis() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/health") {
      const [openCode, codexHealth, devinHealth, antigravityHealth] = await Promise.all([
        opencodeHealth(),
        codex.health(),
        devin.health(),
        antigravity.health().catch(error => ({ installed: false, auth: { state: "unknown" }, error: errorMessage(error) }))
      ]);
      const antigravityBackend = {
        online: antigravityHealth.installed === true && antigravityHealth.auth?.state === "authenticated",
        installed: antigravityHealth.installed === true,
        version: antigravityHealth.version || null,
        auth: antigravityHealth.auth || { state: "unknown" },
        ...(antigravityHealth.error ? { error: redactText(antigravityHealth.error) } : {})
      };
      json(res, 200, {
        version: "0.2.0",
        automationApiVersion: AUTOMATION_API_VERSION,
        online: Boolean(openCode.online || codexHealth.online || devinHealth.online || antigravityBackend.online),
        backends: {
          opencode: openCode,
          codex: codexHealth,
          devin: devinHealth,
          antigravity: antigravityBackend
        },
        terminalAuthConfigured: terminal.configured,
        cliLowMemory: cliMemoryMode.getConfig()
      });
      return;
    }


    if (req.method === "GET" && openCodeTarget?.policyPath === "/api/pocket/providers" && !openCodeTarget.upstreamAlias) {
      await opencodeProviders(new URLSearchParams(openCodeTarget.query).get("refresh") === "1", res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/codex/health") {
      const health = await codex.health();
      json(res, health.online ? 200 : 503, health);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/codex/rpc") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await codexRpc(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/codex/approval") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await codexApproval(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/codex/upload") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await codexUpload(req, res);
      return;
    }

    const codexUploadDeleteMatch = req.method === "DELETE"
      ? url.pathname.match(/^\/api\/codex\/upload\/([0-9a-f-]{36})$/i)
      : null;
    if (codexUploadDeleteMatch) {
      await codexUploadDelete(req, res, codexUploadDeleteMatch[1]);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/codex/events") {
      await codexEvents(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/devin/health") {
      const health = await devin.health();
      json(res, health.online ? 200 : 503, health);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/devin/rpc") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devinRpc(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/devin/notify") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devinNotify(req, res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/devin/permission") {
      if (!claimOperation(req, res, `${req.method}:${url.pathname}`)) return;
      await devinPermissionDecision(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/devin/events") {
      await devinEvents(req, res);
      return;
    }

    if (openCodeTarget) {
      const { policyPath } = openCodeTarget;
      for (const [name, value] of Object.entries(PROXY_SECURITY_HEADERS)) {
        res.setHeader(name, value);
      }
      const isEventStream = req.method === "GET" && (
        policyPath === "/api/event" ||
        policyPath === "/event" ||
        policyPath === "/api/global/event" ||
        policyPath === "/global/event"
      );
      const releaseRelaySlot = (isEventStream ? openCodeSseLimiter : openCodeRelayLimiter).tryAcquire();
      if (!releaseRelaySlot) {
        res.setHeader("retry-after", "1");
        json(res, 429, {
          error: isEventStream
            ? "Too many concurrent OpenCode event streams"
            : "Too many concurrent OpenCode relay requests",
          code: "RELAY_CONCURRENCY_LIMIT"
        });
        return;
      }
      let slotHeldBySleepingStream = false;
      let idempotencyLease = null;
      let responseCapture = null;
      try {
        const isMutation = req.method !== "GET" && req.method !== "HEAD";
        if (isMutation) {
          const principal = resolveIdempotencyPrincipal({
            ownerSession,
            ssoSession,
            basicAuthenticated,
            basicUsername: DEVMOTER_AUTH_USERNAME
          });
          if (!principal) {
            json(res, 401, { error: "Authentication required" });
            return;
          }
          const extracted = extractIdempotencyKey(req.headers, { rawHeaders: req.rawHeaders });
          if (!extracted.ok) {
            json(res, extracted.status, { error: extracted.error, code: extracted.code });
            return;
          }
          const decision = openCodeIdempotency.begin(principal, `${req.method}:${policyPath}`, extracted.key);
          if (decision.status === "replay") {
            replayIdempotentResponse(res, decision.response, PROXY_SECURITY_HEADERS);
            return;
          }
          if (decision.status === "in_progress") {
            json(res, 409, {
              error: "Operation with this idempotency key is already in progress",
              code: "IDEMPOTENCY_IN_PROGRESS",
              duplicate: true,
              outcome: "in_progress",
              operationId: extracted.key
            });
            return;
          }
          if (decision.status === "unreplayable") {
            json(res, 409, {
              error: "Duplicate operation suppressed; previous outcome is unknown",
              code: "DUPLICATE_OPERATION",
              duplicate: true,
              outcome: "unknown",
              operationId: extracted.key
            });
            return;
          }
          idempotencyLease = decision;
          responseCapture = captureIdempotentResponse(res);
        }
        if (isEventStream && openCodeManager.isSleeping()) {
          const passive = await openCodeManager.health({ allowStart: false }).catch(() => ({ sleeping: true }));
          if (req.destroyed || res.destroyed || req.aborted) return;
          if (openCodeManager.isSleeping() && (passive.sleeping || !passive.online)) {
            slotHeldBySleepingStream = true;
            res.writeHead(200, {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              connection: "keep-alive"
            });
            res.write(`event: sleeping\ndata: ${JSON.stringify({ sleeping: true })}\n\n`);
            const heartbeat = setInterval(() => {
              if (!res.writableEnded && !res.destroyed) res.write(": heartbeat\n\n");
            }, 20000);
            const cleanup = () => {
              clearInterval(heartbeat);
              openCodeManager.off("online", onWake);
              releaseRelaySlot();
            };
            const onWake = () => {
              cleanup();
              if (!res.writableEnded && !res.destroyed) res.end();
            };
            openCodeManager.once("online", onWake);
            req.once("close", cleanup);
            res.once("close", cleanup);
            if (!openCodeManager.isSleeping() || req.destroyed || res.destroyed) {
              onWake();
            }
            return;
          }
        }
        if (!isEventStream) openCodeManager.beginRequest();
        try {
          await openCodeManager.ensureRunning();
          if (!openCodeTarget.upstreamAlias && await opencodeSessionRoute(req, res, policyPath)) return;
          await proxy(req, res, openCodeTarget);
        } catch (error) {
          if (!res.headersSent) {
            json(res, Number(error?.status || 503), {
              error: errorMessage(error),
              ...(error?.code ? { code: error.code } : {})
            });
          }
        } finally {
          if (!isEventStream) openCodeManager.endRequest();
        }
      } finally {
        if (idempotencyLease && responseCapture) {
          const captured = responseCapture.finalize();
          if (captured.finished) {
            openCodeIdempotency.complete(idempotencyLease.compositeKey, idempotencyLease.token, captured);
          } else {
            openCodeIdempotency.release(idempotencyLease.compositeKey, idempotencyLease.token);
          }
        }
        if (!slotHeldBySleepingStream) releaseRelaySlot();
      }
      return;
    }

    await serveStatic(req, res);
  } catch (error) {
    if (error instanceof URIError) {
      json(res, 400, { error: "Malformed request path" });
      return;
    }
    console.error(redactLog(error instanceof Error ? error.stack || error.message : String(error)));
    json(res, 500, { error: "DevMoter server error" });
  }
});

const browserSockets = installBrowserWebSocketEndpoint(server, advancedApi.remoteBrowser, browserSocketTickets, {
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  trustedProxies: DEVMOTER_TRUSTED_PROXIES,
  isDeviceActive: deviceId => systemFeatures.isDeviceActive(deviceId),
  audit: browserAudit
});
const terminalSockets = installTerminalWebSocketEndpoint(server, terminal, {
  publicOrigin: DEVMOTER_PUBLIC_ORIGIN,
  trustedProxies: DEVMOTER_TRUSTED_PROXIES
});

server.on("close", () => {
  uploadRegistry.stopPeriodicSweep();
  clearInterval(multiApiCleanupTimer);
  controlPlane.stop();
  cliMemoryMode.shutdown();
  terminal.shutdown();
  void agentRunService.dispose();
  terminalSockets.close();
  browserSockets.close();
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, () => {
    cliMemoryMode.shutdown();
    server.close(() => process.exit(0));
  });
}

server.listen(PORT, HOST, () => {
  console.log(`DevMoter FAST: http://${HOST}:${PORT}`);
  console.log(`DevMoter auth: enabled for ${DEVMOTER_AUTH_USERNAME}`);
  console.log(`OpenCode upstream: ${OPENCODE_URL}`);
  console.log(`OpenCode directory: ${OPENCODE_DIRECTORY}`);
  console.log(`Codex binary: ${process.env.CODEX_BIN || "codex"}`);
  console.log(`Codex cwd: ${process.env.CODEX_CWD || process.cwd()}`);
  console.log(`Devin binary: ${process.env.DEVIN_BIN || "devin"}`);
  console.log(`Antigravity binary: ${process.env.ANTIGRAVITY_BIN || process.env.AGY_BIN || "agy"}`);
  controlPlane.start();
  void controlPlane.dispatchEvent("devmoter.lifecycle", "server.started", {
    startedAt: Date.now(),
    host: HOST,
    port: PORT
  }).catch(error => {
    console.error("Control-plane startup event failed", redactLog(errorMessage(error)));
  });
});
