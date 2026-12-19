import { openCodeStateLabel as stateLabel, openCodeStateGlyph as stateGlyph } from "./opencode/status";
import { isExecutionActive, openCodeIdleOutcomeToExecutionState, type ExecutionState } from "./execution-state.mjs";
import { formatDateTime, formatNumber, formatRelativeTime, getLanguage, speechRecognitionLanguage, t, translateServerMessage } from "./i18n";
import { mergeOpenCodeStreamText, normalizeOpenCodeEvent } from "./opencode-event-compat.mjs";
import { countTranscriptMessages, normalizeExternalThread, sessionContextToMarkdown, sortSessions, type ImportedThread, type SessionSortMode } from "./session-tools.mjs";
import { normalizeModelPricing } from "./model-pricing.mjs";
import { setWakeLockEnabled, setWakeLockExecutionActive, wakeLockEnabled, wakeLockSupported } from "./wake-lock";
import { reconnectDelay, shouldOpenEventSource, shouldScheduleReconnect } from "./reconnect-policy.mjs";
import { createLatestRequestGuard } from "./latest-request.mjs";
import { reconnectAfterSync } from "./reconnect-after-sync.mjs";
import { normalizeOpenCodeSessionList } from "./opencode-session-list.mjs";
import { openCodeSessionLabel } from "./opencode-session-title.mjs";
import { shortModelName } from "./opencode-model-label.mjs";
import { filterOpenCodePickerModels, flattenOpenCodePickerRows, normalizeOpenCodeProviderCatalog, openCodeModelImageInputStatus, openCodePickerWindow, validateSelectedOpenCodeModel, type OpenCodePickerItem } from "./opencode-provider-catalog.mjs";
import { recoverAfterEventOpen } from "./event-recovery.mjs";
import {
  classifySubmissionError,
  latestTurnIdle,
  reconcileSubmissionState,
  shouldKeepAwaitingReply,
  type SubmissionState
} from "./opencode-turn-state.mjs";
import { createPendingSendOperation } from "./opencode-send-operation.mjs";
import { fetchWithTimeout } from "./fetch-with-timeout.mjs";
import { enforceTranscriptLimit } from "./bounded-transcript";
import { renderChatMarkdown } from "./chat-markdown.mjs";
import { chatHistoryTriggerMarkup } from "./chat-history-trigger.mjs";
import { createChatDraftBinding } from "./chat-draft.mjs";
import {
  createAttachmentBatchItem,
  getSendableAttachments,
  markAttachmentCancelled,
  runAttachmentBatch,
  runAttachmentItem,
  type AttachmentUploadStatus
} from "./attachment-batch.mjs";
import { createHistoryRetryNotice, latestAssistantText } from "./chat-transcript-actions.mjs";
import "./opencode-chat.css";
import {
  continueAgentRun,
  guardMessage,
  loopMessage,
  matchRememberedPermission,
  recordAgentAction,
  rememberPermission,
  runPreExecutionGuard,
  scanCommand,
  type CommandScan,
  type LoopResult,
  type PermissionScope
} from "./safety-client";

const FOLLOW_BOTTOM_THRESHOLD = 48;
const REMOTE_REQUEST_TIMEOUT_MS = 120_000;

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function localizedStateLabel(state: ExecutionState): string {
  const key = stateLabel(state);
  return t(`opencode.state.${key}`);
}

function localizedToolStatus(status: string): string {
  switch (status) {
    case "completed": return t("opencode.tool.statusCompleted");
    case "error": return t("opencode.tool.statusError");
    case "running": return t("opencode.tool.statusRunning");
    case "pending": return t("opencode.tool.statusPending");
    default: return translateServerMessage(status);
  }
}

function localizedToolStateSummary(part: Record<string, any>): string {
  const state = part?.state ?? {};
  const status = String(state?.status || "tool");
  const name = String(part?.tool || part?.name || "tool");
  const input = state?.input;
  const target = input?.command ?? input?.filePath ?? input?.path;
  const hint = typeof target === "string" ? target.replace(/\s+/g, " ").slice(0, 100) : "";
  const glyph = status === "completed" ? "✓" : status === "error" ? "!" : status === "running" ? "●" : "·";
  return `${glyph} ${name} · ${localizedToolStatus(status)}${hint ? ` — ${hint}` : ""}`;
}

function localizedModelPricingDetail(value: unknown): string {
  const cost = normalizeModelPricing(value) as Record<string, number> | null;
  const hasPaidRate = Boolean(cost && Object.values(cost).some(rate => rate > 0));
  const zeroBase = cost?.input === 0 && cost?.output === 0;
  const label = hasPaidRate
    ? t("opencode.pricing.paidLabel")
    : zeroBase
      ? t("opencode.pricing.zeroBaseLabel")
      : t("opencode.pricing.unknownLabel");
  const rates = cost
    ? Object.entries(cost).map(([key, rate]) => `${key}: ${formatNumber(rate)}`).join(" / ")
    : t("opencode.pricing.noUpstreamRates");
  return t("opencode.pricing.detail", { label, rates });
}

function localizedPickerGroupName(name: string): string {
  if (name === "使える") return t("opencode.models.groupReady");
  if (name === "キーが必要") return t("opencode.models.groupNeedsKey");
  if (name === "非推奨") return t("opencode.models.groupDeprecated");
  return name;
}

function localizedModelReason(row: {
  needsKey?: boolean;
  requiresKey?: string[];
  available?: boolean;
  enabled?: boolean;
  deprecated?: boolean;
}): string {
  if (row.needsKey) {
    return t("opencode.models.reasonNeedsKey", { keys: (row.requiresKey ?? []).join(", ") });
  }
  if (!row.available) return t("opencode.models.reasonProviderUnavailable");
  if (!row.enabled) {
    return row.deprecated ? t("opencode.models.reasonDeprecated") : t("opencode.models.reasonUnavailable");
  }
  return "";
}

function localizedRole(role: string): string {
  if (role === "user" || role === "assistant" || role === "system" || role === "tool") {
    return t(`opencode.role.${role}`);
  }
  return role;
}

type Json = Record<string, any>;

type OpenCodeModel = {
  id: string;
  name?: string;
  enabled?: boolean;
  status?: string | null;
  capabilities?: Record<string, unknown> | null;
  cost?: ReturnType<typeof normalizeModelPricing>;
  free?: boolean;
  available?: boolean;
  requiresKey?: string[];
  deprecated?: boolean;
};

type OpenCodeProvider = {
  id: string;
  name?: string;
  env?: string[];
  models?: Record<string, Json> | Json[];
};

type OpenCodeAgent = {
  id: string;
  description?: string;
  mode?: "primary" | "subagent" | "all";
  hidden?: boolean;
  model?: {
    providerID?: string;
    modelID?: string;
  };
};

type OpenCodeCommand = {
  name: string;
  template: string;
  description?: string;
  devmoterCustom?: boolean;
  agent?: string;
  model?: {
    providerID?: string;
    modelID?: string;
  };
};

type PendingAttachment = {
  id: string;
  name: string;
  type: string;
  kind: "image" | "file";
  previewUrl?: string;
  uploadId: string;
  size: number;
  status?: AttachmentUploadStatus;
  attempts?: number;
  error?: string;
  file?: File;
};

type OpenCodeSkill = {
  name: string;
  description?: string;
  slash?: boolean;
  location?: string;
};

type OpenCodeSession = {
  id: string;
  title?: string;
  agent?: string;
  model?: {
    providerID?: string;
    modelID?: string;
    id?: string;
  };
  location?: {
    directory?: string;
  } | string;
  time?: {
    created?: number;
    updated?: number;
  };
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    cache?: {
      read?: number;
      write?: number;
    };
  };
  cost?: number;
  messageCount?: number;
  messagesCount?: number;
  message_count?: number;
};

type PendingPermission = {
  id: string;
  sessionID: string;
  action?: string;
  resources?: string[];
  save?: string[];
  metadata?: Json;
};

type QuestionInfo = {
  header?: string;
  question: string;
  options?: Array<{
    label: string;
    description?: string;
  }>;
  multiple?: boolean;
  custom?: boolean;
};

type PendingQuestion = {
  id: string;
  sessionID: string;
  questions: QuestionInfo[];
};

export type OpenCodeController = {
  setOnline(online: boolean): void;
  refresh(): Promise<boolean>;
};

export function mountOpenCodeRemote(root: HTMLElement): OpenCodeController {
  root.innerHTML = `
    <div class="ocx-app">
      <div id="ocxScrim" class="ocx-scrim hidden"></div>

      <aside id="ocxSidebar" class="ocx-sidebar" aria-hidden="true" aria-label="${escapeHtml(t("opencode.sidebar.aria"))}" inert>
        <div class="ocx-sidebar-head">
          <div class="ocx-history-identity">
            <span class="ocx-history-icon" aria-hidden="true">◈</span>
            <span class="ocx-history-copy">
              <span class="ocx-history-title">
                <strong>OpenCode</strong>
                <span id="ocxSideStatus" class="ocx-side-status" data-state="offline" role="status" aria-label="${escapeHtml(t("opencode.sideStatus.offline"))}"><i aria-hidden="true"></i><span>${escapeHtml(t("opencode.sideStatus.offline"))}</span></span>
              </span>
              <small id="ocxSidebarDirectory">${escapeHtml(t("opencode.sidebar.directoryFallback"))}</small>
            </span>
          </div>
          <button id="ocxSidebarClose" class="ocx-icon" type="button" aria-label="${escapeHtml(t("common.close"))}">×</button>
        </div>

        <button id="ocxNewSessionSide" class="ocx-new-session" type="button">
          <span>${escapeHtml(t("opencode.sidebar.newChat"))}</span>
        </button>

        <div class="ocx-sidebar-scroll">

        <label class="ocx-search">
          <span>⌕</span>
          <input id="ocxSessionSearch" type="search" placeholder="${escapeHtml(t("opencode.sidebar.searchPlaceholder"))}" />
        </label>

        <div class="ocx-session-toolbar">
          <label>
            <select id="ocxSessionSort" aria-label="${escapeHtml(t("opencode.sidebar.sortAria"))}">
              <option value="recent">${escapeHtml(t("opencode.sidebar.sortRecent"))}</option>
              <option value="created">${escapeHtml(t("opencode.sidebar.sortCreated"))}</option>
              <option value="messages">${escapeHtml(t("opencode.sidebar.sortMessages"))}</option>
            </select>
          </label>
        </div>

        <div id="ocxAttention" class="ocx-attention hidden" aria-label="${escapeHtml(t("opencode.sidebar.attentionAria"))}"></div>

        <div class="ocx-side-section">
          <div class="ocx-side-label">
            <span>${escapeHtml(t("opencode.sidebar.historyHeading"))}</span>
            <button id="ocxRefresh" class="ocx-icon ocx-refresh" type="button" aria-label="${escapeHtml(t("common.refresh"))}" title="${escapeHtml(t("common.refresh"))}">↻</button>
          </div>
          <div id="ocxSessions" class="ocx-sessions">
            <div class="ocx-empty">${escapeHtml(t("opencode.sidebar.connecting"))}</div>
          </div>
        </div>

        </div>

      </aside>

      <header class="ocx-topbar">
        ${chatHistoryTriggerMarkup({ id: "ocxMenu", className: "ocx-icon", ariaLabel: t("nav.openChatHistoryAria"), title: t("nav.chatHistoryTitle") })}

        <button id="ocxSessionTitleButton" class="ocx-session-title" type="button">
          <strong id="ocxSessionTitle">OpenCode</strong>
          <small id="ocxSessionMeta">${escapeHtml(t("opencode.topbar.noSession"))}</small>
        </button>

        <button id="ocxModelButton" type="button" class="ocx-context-button">${escapeHtml(t("opencode.topbar.modelFallback"))}</button>
        <button id="ocxNewSessionTop" class="ocx-icon" type="button" aria-label="${escapeHtml(t("opencode.sidebar.newSessionAria"))}" title="${escapeHtml(t("opencode.sidebar.newSessionAria"))}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg></button>
      </header>

      <main class="ocx-main">
        <div id="ocxTranscript" class="ocx-transcript">
          <div class="ocx-welcome">
            <div class="ocx-mark">></div>
            <h2>${escapeHtml(t("opencode.welcome.title"))}</h2>
            <p>${escapeHtml(t("opencode.welcome.subtitle"))}</p>
            <div class="ocx-welcome-hints">
              <button type="button" data-hint="plan">${escapeHtml(t("opencode.welcome.hintPlan"))}</button>
              <button type="button" data-hint="build">${escapeHtml(t("opencode.welcome.hintBuild"))}</button>
              <button type="button" data-hint="command">${escapeHtml(t("opencode.welcome.hintCommand"))}</button>
            </div>
          </div>
        </div>
      </main>

      <section id="ocxPermission" class="ocx-dock ocx-permission hidden">
        <div class="ocx-dock-copy">
          <span class="ocx-eyebrow">${escapeHtml(t("opencode.permission.eyebrow"))}</span>
          <strong id="ocxPermissionTitle">${escapeHtml(t("opencode.permission.defaultTitle"))}</strong>
          <pre id="ocxPermissionDetail"></pre>
        </div>
        <div class="ocx-dock-actions three">
          <button id="ocxPermissionReject" type="button">${escapeHtml(t("opencode.permission.reject"))}</button>
          <button id="ocxPermissionOnce" type="button">${escapeHtml(t("opencode.permission.allowOnce"))}</button>
          <button id="ocxPermissionAlways" class="primary" type="button">${escapeHtml(t("opencode.permission.alwaysAllow"))}</button>
        </div>
      </section>

      <section id="ocxQuestion" class="ocx-dock ocx-question hidden">
        <div class="ocx-dock-copy">
          <span class="ocx-eyebrow">${escapeHtml(t("opencode.question.eyebrow"))}</span>
          <strong id="ocxQuestionHeader">${escapeHtml(t("opencode.question.defaultHeader"))}</strong>
          <p id="ocxQuestionText"></p>
          <div id="ocxQuestionOptions" class="ocx-question-options"></div>
          <input id="ocxQuestionCustom" class="ocx-question-custom hidden" type="text" placeholder="${escapeHtml(t("opencode.question.customPlaceholder"))}" />
        </div>
        <div class="ocx-dock-actions">
          <button id="ocxQuestionReject" type="button">${escapeHtml(t("opencode.question.skip"))}</button>
          <button id="ocxQuestionSubmit" class="primary" type="button">${escapeHtml(t("opencode.question.submit"))}</button>
        </div>
      </section>

      <section class="ocx-composer-wrap">
        <div id="ocxSlashPalette" class="ocx-slash-palette hidden"></div>
        <div id="ocxContextPalette" class="ocx-slash-palette hidden" role="listbox" aria-label="${escapeHtml(t("opencode.composer.contextPaletteAria"))}"></div>

        <form id="ocxPromptForm" class="ocx-composer">
          <div id="ocxAttachmentStrip" class="ocx-attachment-strip hidden"></div>
          <textarea
            id="ocxPromptInput" enterkeyhint="send"
            rows="1"
            placeholder="${escapeHtml(t("opencode.composer.promptPlaceholder"))}"
            aria-label="${escapeHtml(t("opencode.composer.promptAria"))}"
            disabled
          ></textarea>

          <div class="ocx-composer-foot">
            <div class="ocx-composer-left">
              <button id="ocxPlus" type="button" class="ocx-mini-button" aria-label="${escapeHtml(t("opencode.composer.attachAria"))}">+</button>
              <button id="ocxSlashButton" type="button" class="ocx-mini-button" aria-label="${escapeHtml(t("opencode.commands.openPalette"))}" title="${escapeHtml(t("opencode.commands.openPalette"))}">/</button>
              <span id="ocxActivity" class="ocx-activity">${escapeHtml(t("opencode.activity.offline"))}</span>
            </div>
            <div class="ocx-composer-actions">
              <button id="ocxVoice" type="button" class="ocx-mini-button" aria-label="${escapeHtml(t("opencode.composer.voiceAria"))}">♩</button>
              <button id="ocxSend" class="ocx-send" type="submit" disabled aria-label="${escapeHtml(t("common.send"))}">↑</button>
            </div>
          </div>
        </form>
        <div id="ocxAttachmentMenu" class="ocx-attachment-menu hidden">
          <button id="ocxImageButton" type="button">▧ ${escapeHtml(t("opencode.composer.imageButton"))}</button>
          <button id="ocxFileButton" type="button">⌑ ${escapeHtml(t("opencode.composer.fileButton"))}</button>
          <button id="ocxCopyLatest" type="button">${escapeHtml(t("chat.copyLatest.button"))}</button>
        </div>
        <input id="ocxImageInput" type="file" accept="image/*" multiple hidden />
        <input id="ocxFileInput" type="file" multiple hidden />
      </section>

      <div id="ocxToast" class="ocx-toast hidden" role="status" aria-live="polite"></div>

      <div id="ocxModal" class="ocx-modal hidden" role="dialog" aria-modal="true" aria-labelledby="ocxModalTitle" aria-describedby="ocxModalSubtitle">
        <div class="ocx-modal-card">
          <div class="ocx-modal-head">
            <div>
              <strong id="ocxModalTitle">OpenCode</strong>
              <p id="ocxModalSubtitle"></p>
            </div>
            <button id="ocxModalClose" class="ocx-icon" type="button" aria-label="${escapeHtml(t("common.close"))}">×</button>
          </div>
          <div id="ocxModalBody" class="ocx-modal-body"></div>
        </div>
      </div>
    </div>
  `;

  const sidebar = root.querySelector<HTMLElement>("#ocxSidebar")!;
  const scrim = root.querySelector<HTMLElement>("#ocxScrim")!;
  const sidebarDirectory = root.querySelector<HTMLElement>("#ocxSidebarDirectory")!;
  const sidebarClose = root.querySelector<HTMLButtonElement>("#ocxSidebarClose")!;
  const menu = root.querySelector<HTMLButtonElement>("#ocxMenu")!;
  const newSessionSide = root.querySelector<HTMLButtonElement>("#ocxNewSessionSide")!;
  const newSessionTop = root.querySelector<HTMLButtonElement>("#ocxNewSessionTop")!;
  const sessionSearch = root.querySelector<HTMLInputElement>("#ocxSessionSearch")!;
  const sessionsEl = root.querySelector<HTMLDivElement>("#ocxSessions")!;
  const sessionSort = root.querySelector<HTMLSelectElement>("#ocxSessionSort")!;
  const attention = root.querySelector<HTMLDivElement>("#ocxAttention")!;
  const refreshButton = root.querySelector<HTMLButtonElement>("#ocxRefresh")!;
  const sideStatus = root.querySelector<HTMLElement>("#ocxSideStatus")!;
  const sessionTitleButton = root.querySelector<HTMLButtonElement>("#ocxSessionTitleButton")!;
  const sessionTitle = root.querySelector<HTMLElement>("#ocxSessionTitle")!;
  const sessionMeta = root.querySelector<HTMLElement>("#ocxSessionMeta")!;
  const transcript = root.querySelector<HTMLDivElement>("#ocxTranscript")!;
  let followsBottom = true;
  const followLatest = () => {
    enforceTranscriptLimit(transcript);
    if (followsBottom) transcript.scrollTop = transcript.scrollHeight;
  };
  transcript.addEventListener("scroll", () => {
    followsBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= FOLLOW_BOTTOM_THRESHOLD;
  }, { passive: true });

  const TRANSCRIPT_NODE_LIMIT = 400;
  function trimTranscript() {
    if (transcript.childElementCount <= TRANSCRIPT_NODE_LIMIT) return;

    const liveRows = new Set(
      [...liveText.values(), ...liveReasoning.values()]
        .map(node => node.closest(".ocx-message-row, .ocx-reasoning"))
        .filter((node): node is Element => Boolean(node))
    );

    let candidate = transcript.firstElementChild;
    while (transcript.childElementCount > TRANSCRIPT_NODE_LIMIT && candidate) {
      const next = candidate.nextElementSibling;
      if (!liveRows.has(candidate)) candidate.remove();
      candidate = next;
    }
  }
  const permission = root.querySelector<HTMLElement>("#ocxPermission")!;
  const permissionTitle = root.querySelector<HTMLElement>("#ocxPermissionTitle")!;
  const permissionDetail = root.querySelector<HTMLElement>("#ocxPermissionDetail")!;
  const permissionReject = root.querySelector<HTMLButtonElement>("#ocxPermissionReject")!;
  const permissionOnce = root.querySelector<HTMLButtonElement>("#ocxPermissionOnce")!;
  const permissionAlways = root.querySelector<HTMLButtonElement>("#ocxPermissionAlways")!;
  const questionDock = root.querySelector<HTMLElement>("#ocxQuestion")!;
  const questionHeader = root.querySelector<HTMLElement>("#ocxQuestionHeader")!;
  const questionText = root.querySelector<HTMLElement>("#ocxQuestionText")!;
  const questionOptions = root.querySelector<HTMLDivElement>("#ocxQuestionOptions")!;
  const questionCustom = root.querySelector<HTMLInputElement>("#ocxQuestionCustom")!;
  const questionReject = root.querySelector<HTMLButtonElement>("#ocxQuestionReject")!;
  const questionSubmit = root.querySelector<HTMLButtonElement>("#ocxQuestionSubmit")!;
  const modelButton = root.querySelector<HTMLButtonElement>("#ocxModelButton")!;
  const slashPalette = root.querySelector<HTMLDivElement>("#ocxSlashPalette")!;
  const contextPalette = root.querySelector<HTMLDivElement>("#ocxContextPalette")!;
  const promptForm = root.querySelector<HTMLFormElement>("#ocxPromptForm")!;
  const promptInput = root.querySelector<HTMLTextAreaElement>("#ocxPromptInput")!;
  const plus = root.querySelector<HTMLButtonElement>("#ocxPlus")!;
  const voice = root.querySelector<HTMLButtonElement>("#ocxVoice")!;
  const attachmentStrip = root.querySelector<HTMLDivElement>("#ocxAttachmentStrip")!;
  const attachmentMenu = root.querySelector<HTMLDivElement>("#ocxAttachmentMenu")!;
  const imageButton = root.querySelector<HTMLButtonElement>("#ocxImageButton")!;
  const fileButton = root.querySelector<HTMLButtonElement>("#ocxFileButton")!;
  const imageInput = root.querySelector<HTMLInputElement>("#ocxImageInput")!;
  const fileInput = root.querySelector<HTMLInputElement>("#ocxFileInput")!;
  const slashButton = root.querySelector<HTMLButtonElement>("#ocxSlashButton")!;
  const activity = root.querySelector<HTMLElement>("#ocxActivity")!;
  const send = root.querySelector<HTMLButtonElement>("#ocxSend")!;
  const toast = root.querySelector<HTMLDivElement>("#ocxToast")!;
  const modal = root.querySelector<HTMLDivElement>("#ocxModal")!;
  const modalTitle = root.querySelector<HTMLElement>("#ocxModalTitle")!;
  const modalSubtitle = root.querySelector<HTMLElement>("#ocxModalSubtitle")!;
  const modalBody = root.querySelector<HTMLDivElement>("#ocxModalBody")!;
  const modalClose = root.querySelector<HTMLButtonElement>("#ocxModalClose")!;
  const backgroundRegions = [".ocx-topbar", ".ocx-main", ".ocx-composer-wrap", "#ocxPermission", "#ocxQuestion"]
    .map(selector => root.querySelector<HTMLElement>(selector)!);
  let sidebarReturnFocus: HTMLElement | null = null;
  let modalReturnFocus: HTMLElement | null = null;

  function dockedSidebar() {
    return window.matchMedia("(min-width: 900px)").matches;
  }

  function syncOverlayState() {
    const historyOpen = sidebar.classList.contains("open");
    const modalOpen = !modal.classList.contains("hidden");
    const runtime = modal.classList.contains("ocx-runtime-modal");
    const docked = historyOpen && dockedSidebar();
    sidebar.inert = !historyOpen;
    modal.inert = !modalOpen;
    for (const region of backgroundRegions) region.inert = (historyOpen && !docked) || (modalOpen && !runtime);
    menu.setAttribute("aria-expanded", String(historyOpen));
    root.querySelector(".ocx-app")?.classList.toggle("ocx-history-docked", docked);
  }
  syncOverlayState();
  plus.setAttribute("aria-expanded", "false");

  function isVisibleFocusTarget(target: HTMLElement | null): target is HTMLElement {
    return Boolean(target?.isConnected && !target.closest('[inert], [aria-hidden="true"]') && target.getClientRects().length);
  }

  function restoreOverlayFocus(target: HTMLElement | null) {
    if (isVisibleFocusTarget(target)) target.focus({ preventScroll: true });
    else if (isVisibleFocusTarget(menu)) menu.focus({ preventScroll: true });
  }
  const composerWrap = root.querySelector<HTMLElement>(".ocx-composer-wrap")!;
  const app = root.querySelector<HTMLElement>(".ocx-app")!;
  const measureDocks = () => {
    const permissionHeight = permission.classList.contains("hidden") ? 0 : permission.getBoundingClientRect().height;
    const questionHeight = questionDock.classList.contains("hidden") ? 0 : questionDock.getBoundingClientRect().height;
    app.style.setProperty("--ocx-composer-height", `${composerWrap.getBoundingClientRect().height}px`);
    app.style.setProperty("--ocx-permission-height", `${permissionHeight}px`);
    app.style.setProperty("--ocx-question-height", `${questionHeight}px`);
    app.style.setProperty("--ocx-dock-height", `${permissionHeight + questionHeight + (permissionHeight ? 8 : 0) + (questionHeight ? 8 : 0)}px`);
    app.classList.toggle("ocx-multiple-docks", permissionHeight > 0 && questionHeight > 0);
    followLatest();
  };
  if (typeof ResizeObserver !== "undefined") {
    const dockObserver = new ResizeObserver(measureDocks);
    dockObserver.observe(composerWrap);
    dockObserver.observe(permission);
    dockObserver.observe(questionDock);
  }

  let online = false;
  let executionState: ExecutionState = "offline";
  let providers: OpenCodeProvider[] = [];
  let providerDefaults: Record<string, string> = {};
  let connectedProviders = new Set<string>();
  let agents: OpenCodeAgent[] = [];
  let commands: OpenCodeCommand[] = [];
  let skills: OpenCodeSkill[] = [];
  let sessions: OpenCodeSession[] = [];
  let sessionListStatus: "loading" | "offline" | "error" | "ready" = "loading";
  const sessionListRequests = createLatestRequestGuard();
  const refreshRequests = createLatestRequestGuard();
  const contextRequests = createLatestRequestGuard();
  const permissionRequests = createLatestRequestGuard();
  const questionRequests = createLatestRequestGuard();
  const executionStateRequests = createLatestRequestGuard();
  const sessionSelectionRequests = createLatestRequestGuard();
  let contextAbortController: AbortController | null = null;
  let latestSessionListRequest = 0;
  const providerCatalogRequests = createLatestRequestGuard();
  let activeSession: OpenCodeSession | null = null;
  let sessionSortMode = (localStorage.getItem("opencode-pocket-session-sort") || "recent") as SessionSortMode;
  if (!["recent", "created", "messages"].includes(sessionSortMode)) sessionSortMode = "recent";
  const sessionMessageCounts = new Map<string, number>();
  // First user prompt per session, used only for display labels (stored titles stay untouched).
  const sessionFirstPrompts = new Map<string, string>();
  const sessionLabel = (session: Json | null | undefined) =>
    openCodeSessionLabel(session, { firstPrompt: session?.id ? sessionFirstPrompts.get(session.id) : undefined, language: getLanguage() });
  function noteFirstPrompt(text: string) {
    if (!activeSession?.id || !text.trim() || sessionFirstPrompts.has(activeSession.id)) return false;
    sessionFirstPrompts.set(activeSession.id, text);
    return true;
  }
  function syncSessionLabels() {
    if (activeSession) sessionTitle.textContent = sessionLabel(activeSession);
    renderSessions();
    renderAttention();
  }
  const sessionStates = new Map<string, ExecutionState>();
  let importedThreads: ImportedThread[] = [];
  try {
    const savedImports = JSON.parse(localStorage.getItem("opencode-pocket-imported-threads") || "[]");
    importedThreads = Array.isArray(savedImports) ? savedImports.slice(0, 20) : [];
  } catch {
    importedThreads = [];
  }
  sessionSort.value = sessionSortMode;
  let eventSource: EventSource | null = null;
  let reconnectTimer: number | null = null;
  let reconnectAttempts = 0;
  let refreshTimer: number | null = null;
  let providerRefreshTimer: number | null = null;
  let runtimePickerVisible = false;
  let modelPickerQuery = "";
  let modelPickerFree = false;
  let modelPickerAvailable = false;
  let modelPickerNeedsKey = false;
  let modelPickerDeprecatedOpen = false;
  type ModelPickerFilter = "all" | "free" | "available" | "needsKey" | "deprecated";
  const MODEL_FILTERS: ModelPickerFilter[] = ["all", "free", "available", "needsKey", "deprecated"];
  const MODEL_FILTER_LABELS: Record<ModelPickerFilter, string> = {
    all: t("opencode.models.filterAll"),
    free: t("opencode.models.filterFree"),
    available: t("opencode.models.filterAvailable"),
    needsKey: t("opencode.models.filterNeedsKey"),
    deprecated: t("opencode.models.filterDeprecated")
  };
  const currentModelFilter = (): ModelPickerFilter =>
    modelPickerFree ? "free" : modelPickerAvailable ? "available" : modelPickerNeedsKey ? "needsKey" : modelPickerDeprecatedOpen ? "deprecated" : "all";
  function applyModelFilter(value: ModelPickerFilter) {
    modelPickerFree = value === "free";
    modelPickerAvailable = value === "available";
    modelPickerNeedsKey = value === "needsKey";
    modelPickerDeprecatedOpen = value === "deprecated";
  }
  let modelPickerRows: OpenCodePickerItem[] = [];
  const modelPickerExpandedKeyProviders = new Set<string>();
  let modelPickerWindowKey = "";
  const MODEL_ROW_PX = 56;
  const PROVIDER_REFRESH_MS = 45_000;
  let liveFallbackTimer: number | null = null;
  let lastLiveEventAt = 0;
  let toastTimer: number | null = null;
  let pendingPermission: PendingPermission | null = null;
  let pendingPermissionSafety = "";
  let pendingQuestion: PendingQuestion | null = null;
  let questionAnswers: Array<Set<string>> = [];
  let contextExecutionState: ExecutionState | null = null;
  let contextTurnIdle = false;
  // Deadline while a sent prompt still waits for its reply in this session.
  let awaitingReply: { sessionId: string; until: number } | null = null;
  const AWAITING_REPLY_MS = 10 * 60_000;
  let submitInFlight = false;
  const pendingPromptOperation = createPendingSendOperation(operationId);
  let submissionState: SubmissionState = "idle";
  let createSessionPromise: Promise<string | null> | null = null;
  let resumeSyncInFlight = false;
  const liveText = new Map<string, HTMLElement>();
  // Raw assistant text is canonical; rendered Markdown never supplies stream state.
  const assistantText = new WeakMap<HTMLElement, string>();
  const liveReasoning = new Map<string, HTMLElement>();
  const livePartKinds = new Map<string, "text" | "reasoning">();
  let directory = "";
  type AgentMode = "plan" | "build";
  let selectedAgent =
    localStorage.getItem("opencode-pocket-opencode-agent") || "build";
  let selectedModel: { providerID: string; modelID: string } | null = null;
  let pendingAttachments: PendingAttachment[] = [];
  const attachmentControllers = new Map<string, AbortController>();
  let selectedContextRefs: Array<{ path: string; kind: "file" | "folder" }> = [];
  let contextRequestSerial = 0;
  // Session selected by a switch whose history has not been rendered yet.
  let unloadedSwitchSessionId: string | null = null;
  const drafts = createChatDraftBinding<{
    attachments: PendingAttachment[];
    contextRefs: Array<{ path: string; kind: "file" | "folder" }>;
  }>({
    provider: "opencode",
    input: promptInput,
    storage: window.sessionStorage,
    getProjectId: () => localStorage.getItem("opencode-pocket-project"),
    takeExtras: () => ({ attachments: pendingAttachments, contextRefs: selectedContextRefs }),
    restoreExtras: extras => {
      pendingAttachments = extras?.attachments ?? [];
      selectedContextRefs = extras?.contextRefs ?? [];
      hideProjectContextPalette();
      renderAttachments();
    },
    onRestore: () => resizeComposer()
  });

  try {
    const saved = JSON.parse(localStorage.getItem("opencode-pocket-model") || "null");
    if (saved?.providerID && saved?.modelID) {
      selectedModel = {
        providerID: String(saved.providerID),
        modelID: String(saved.modelID)
      };
    }
  } catch {
    selectedModel = null;
  }

  function closeAttachmentMenu() {
    attachmentMenu.classList.add("hidden");
    plus.setAttribute("aria-expanded", "false");
  }

  function closeComposerMenus() {
    closeAttachmentMenu();
    slashPalette.classList.add("hidden");
    contextRequestSerial += 1;
    hideProjectContextPalette();
  }

  function openSidebar() {
    if (!modal.classList.contains("hidden") || sidebar.classList.contains("open")) return;
    sidebarReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : menu;
    closeComposerMenus();
    window.dispatchEvent(new CustomEvent("devmoter:close-global-nav"));
    renderSessions(); // refresh relative ages that may have gone stale while closed
    sidebar.classList.add("open");
    sidebar.setAttribute("aria-hidden", "false");
    if (dockedSidebar()) {
      sidebar.removeAttribute("role");
      sidebar.removeAttribute("aria-modal");
      scrim.classList.add("hidden");
      syncOverlayState();
      return;
    }
    sidebar.setAttribute("role", "dialog");
    sidebar.setAttribute("aria-modal", "true");
    scrim.classList.remove("hidden");
    syncOverlayState();
    sidebarClose.focus({ preventScroll: true });
  }

  function closeSidebar() {
    const restoreFocus = sidebar.contains(document.activeElement);
    sidebar.classList.remove("open");
    sidebar.setAttribute("aria-hidden", "true");
    scrim.classList.add("hidden");
    sidebar.removeAttribute("role");
    sidebar.removeAttribute("aria-modal");
    syncOverlayState();
    if (restoreFocus) restoreOverlayFocus(sidebarReturnFocus);
    sidebarReturnFocus = null;
  }

  function openModal(title: string, subtitle = "") {
    if (modal.classList.contains("hidden")) {
      modalReturnFocus = sidebar.contains(document.activeElement) ? menu
        : document.activeElement instanceof HTMLElement ? document.activeElement : menu;
    }
    closeSidebar();
    closeComposerMenus();
    window.dispatchEvent(new CustomEvent("devmoter:close-global-nav"));
    modal.classList.remove("ocx-runtime-modal");
    modalTitle.textContent = title;
    modalSubtitle.textContent = subtitle;
    modal.classList.remove("hidden");
    syncOverlayState();
    modalClose.focus({ preventScroll: true });
  }

  function closeModal() {
    const restoreFocus = modal.contains(document.activeElement);
    runtimePickerVisible = false;
    modal.classList.remove("ocx-runtime-modal");
    modal.classList.add("hidden");
    syncOverlayState();
    if (restoreFocus) restoreOverlayFocus(modalReturnFocus);
    modalReturnFocus = null;
  }

  function showToast(message: string) {
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toast.textContent = message;
    toast.classList.remove("hidden");
    requestAnimationFrame(() => toast.classList.add("show"));
    toastTimer = window.setTimeout(() => {
      toast.classList.remove("show");
      window.setTimeout(() => toast.classList.add("hidden"), 180);
      toastTimer = null;
    }, 1600);
  }

  function setActivity(value: string, state = value) {
    activity.textContent = value;
    activity.dataset.state = state;
  }

  function executionLabel(state: ExecutionState) {
    switch (state) {
      case "offline": return t("opencode.activity.offline");
      case "reconnecting": return t("opencode.activity.reconnecting");
      case "idle": return t("opencode.activity.ready");
      case "running": return t("opencode.activity.working");
      case "waiting_for_approval": return t("opencode.activity.permission");
      case "waiting_for_input": return t("opencode.activity.input");
      case "completed": return t("opencode.activity.completed");
      case "failed": return t("opencode.activity.failed");
      case "interrupted": return t("opencode.activity.interrupted");
    }
  }

  function setSubmissionState(next: SubmissionState) {
    submissionState = next;
    send.dataset.submissionState = next;
    if (next === "sending") {
      send.setAttribute("aria-busy", "true");
    } else {
      send.removeAttribute("aria-busy");
    }
  }

  function setExecutionState(next: ExecutionState) {
    const previous = executionState;
    executionState = next;
    const reconciled = reconcileSubmissionState({ submissionState, executionState: next });
    if (reconciled !== submissionState) setSubmissionState(reconciled);
    const active = isExecutionActive(next);
    setWakeLockExecutionActive("opencode", active);
    if (activeSession) sessionStates.set(activeSession.id, next);
    renderAttention();

    send.textContent = active ? "■" : "↑";
    send.classList.toggle("stop", active);
    send.setAttribute("aria-label", active ? t("common.stop") : t("common.send"));
    send.disabled = !online || next === "reconnecting";
    setActivity(executionLabel(next), next);

    if (active) startLiveFallback();
    else stopLiveFallback();

    if (previous !== next) {
      window.dispatchEvent(new CustomEvent("devmoter-agent-state", {
        detail: { backend: "opencode", sessionId: activeSession?.id || null, state: next }
      }));
    }
  }

  function setControlsEnabled(value: boolean) {
    promptInput.disabled = !value;
    send.disabled = !value;
    newSessionSide.disabled = !value;
    newSessionTop.disabled = !value;
    modelButton.disabled = !value;
    slashButton.disabled = !value;
  }

  function operationId() {
    return globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }

  async function api<T = Json>(
    path: string,
    init: RequestInit = {},
    options: { operationId?: string } = {}
  ): Promise<T> {
    const method = String(init.method || "GET").toUpperCase();
    const mutating = method !== "GET" && method !== "HEAD";
    const opId = mutating ? (options.operationId || operationId()) : "";
    let res: Response;

    try {
      res = await fetchWithTimeout(
        (input, request) => fetch(input, request),
        `/api/opencode${path}`,
        {
          ...init,
          headers: {
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...(init.headers || {}),
            ...(opId ? { "x-pocket-operation-id": opId } : {}),
            ...(localStorage.getItem("opencode-pocket-project") ? { "x-pocket-project-id": localStorage.getItem("opencode-pocket-project")! } : {})
          },
          cache: method === "GET" ? "no-store" : undefined
        },
        REMOTE_REQUEST_TIMEOUT_MS,
        () => new Error(t("opencode.errors.timeout"))
      );
    } catch (error) {
      if (mutating) {
        const unknownError = new Error(
          t("opencode.errors.mutationUnknown", { operationId: opId }),
          { cause: error }
        ) as Error & { outcome?: "unknown" };
        unknownError.outcome = "unknown";
        throw unknownError;
      }
      throw error;
    }

    if (res.status === 204) return undefined as T;

    const text = await res.text();
    const contentType = res.headers.get("content-type") || "";
    let payload: any;

    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        const preview = text.slice(0, 180).replace(/\s+/g, " ");
        throw new Error(
          t("opencode.errors.nonJson", {
            status: res.status,
            contentType: contentType || t("common.unknown"),
            preview
          })
        );
      }
    }

    if (!res.ok) {
      if (payload?.duplicate) {
        const dupError = new Error(
          t("opencode.errors.duplicate", { operationId: String(payload?.operationId || opId) })
        ) as Error & { status?: number };
        dupError.status = res.status;
        throw dupError;
      }
      const message =
        payload?.error?.data?.message ||
        payload?.error?.message ||
        (typeof payload?.error === "string" ? payload.error : "") ||
        payload?.message ||
        t("opencode.errors.httpError", { status: res.status });
      const httpError = new Error(translateServerMessage(String(message))) as Error & { status?: number };
      httpError.status = res.status;
      throw httpError;
    }

    if (
      payload &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      Object.prototype.hasOwnProperty.call(payload, "data")
    ) {
      return payload.data as T;
    }

    return payload as T;
  }

  async function devmoterApi<T = Json>(path: string, init: RequestInit = {}): Promise<T> {
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
    if (method !== "GET" && method !== "HEAD" && !headers.has("x-pocket-operation-id")) {
      headers.set("x-pocket-operation-id", operationId());
    }
    const res = await fetchWithTimeout(
      (input, request) => fetch(input, request),
      path,
      { ...init, headers, cache: method === "GET" ? "no-store" : undefined },
      REMOTE_REQUEST_TIMEOUT_MS,
      () => new Error(t("opencode.errors.devmoterTimeout"))
    );
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload?.error
          ? translateServerMessage(String(payload.error))
          : t("opencode.errors.devmoterHttpError", { status: res.status })
      );
    }
    return payload as T;
  }

  function normalizeModels(provider: OpenCodeProvider): OpenCodeModel[] {
    const raw = provider.models;
    if (!raw) return [];
    const entries = Array.isArray(raw)
      ? raw.map(model => [String(model.id ?? model.modelID ?? ""), model] as const)
      : Object.entries(raw);
    return entries
      .map(([id, model]) => {
        const record = (model ?? {}) as Json;
        const cost = normalizeModelPricing(record.cost);
        const requiresKey = Array.isArray(record.requiresKey)
          ? record.requiresKey.map((key: unknown) => String(key)).filter(Boolean)
          : Array.isArray(provider.env) ? provider.env.map(key => String(key)).filter(Boolean) : [];
        const status = record.status ?? null;
        return {
          id: String(record.id ?? record.modelID ?? id),
          name: String(record.name ?? record.id ?? id),
          cost,
          enabled: record.enabled,
          status,
          capabilities: record.capabilities,
          free: cost?.input === 0 && cost?.output === 0,
          available: typeof record.available === "boolean" ? record.available : connectedProviders.has(provider.id),
          requiresKey,
          deprecated: record.deprecated === true || status === "deprecated"
        };
      })
      .filter(model => model.id)
      .sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));
  }

  function currentModelName() {
    if (!selectedModel) return t("common.default");
    const provider = providers.find(item => item.id === selectedModel?.providerID);
    const model = provider
      ? normalizeModels(provider).find(item => item.id === selectedModel?.modelID)
      : null;
    return model?.name || selectedModel.modelID;
  }

  // The composer has no mode toggle: the server-side read-only policy follows
  // the selected agent ("plan" is read-only, every other agent builds).
  function agentModeFor(agentID: string): AgentMode {
    return agentID === "plan" ? "plan" : "build";
  }

  function updateContextUI() {
    modelButton.textContent = currentModelName();
    const modelTitle = selectedModel
      ? `${selectedModel.providerID} / ${selectedModel.modelID}`
      : t("opencode.topbar.defaultProviderModel");
    const pricingProvider = providers.find(item => item.id === selectedModel?.providerID);
    const pricingModel = pricingProvider ? normalizeModels(pricingProvider).find(item => item.id === selectedModel?.modelID) : null;
    modelButton.title = `${modelTitle} · ${localizedModelPricingDetail(pricingModel?.cost)}`;
    modelButton.setAttribute("aria-label", t("opencode.topbar.modelAria", { detail: modelTitle }));

    const meta = [
      activeSession?.agent || selectedAgent || "build",
      activeSession?.model?.modelID || activeSession?.model?.id || selectedModel?.modelID || t("common.default")
    ].filter(Boolean);
    sessionMeta.textContent = activeSession ? meta.join(" · ") : t("opencode.topbar.noSession");
    const workspace = sessionDirectory(activeSession) || directory;
    if (workspace) sessionMeta.textContent = `${workspace} · ${sessionMeta.textContent}`;
    sessionMeta.title = sessionMeta.textContent;
  }

  function resizeComposer() {
    promptInput.style.height = "auto";
    promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
  }

  function sessionDirectory(session: OpenCodeSession | null) {
    if (!session) return directory;
    if (typeof session.location === "string") return session.location;
    return session.location?.directory || directory;
  }

  function renderAttention() {
    attention.replaceChildren();
    if (!sessions.length) {
      attention.classList.add("hidden");
      return;
    }

    const priority: Record<ExecutionState, number> = {
      waiting_for_approval: 0,
      waiting_for_input: 1,
      running: 2,
      failed: 3,
      interrupted: 4,
      completed: 5,
      reconnecting: 6,
      offline: 7,
      idle: 8
    };

    const items = sortSessions(sessions, "recent", sessionMessageCounts)
      .sort((a, b) => {
        const aState = sessionStates.get(a.id) || "idle";
        const bState = sessionStates.get(b.id) || "idle";
        return priority[aState] - priority[bState];
      })
      .slice(0, 8);

    attention.classList.remove("hidden");
    const heading = document.createElement("div");
    heading.className = "ocx-attention-label";
    heading.textContent = t("opencode.attention.heading");
    attention.appendChild(heading);

    for (const session of items) {
      const state = sessionStates.get(session.id) || "idle";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ocx-attention-row " + state;
      const glyph = document.createElement("span");
      glyph.className = "ocx-attention-glyph";
      glyph.textContent = stateGlyph(state);
      const copy = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = sessionLabel(session);
      const meta = document.createElement("small");
      meta.textContent = localizedStateLabel(state);
      copy.append(title, meta);
      button.append(glyph, copy);
      button.addEventListener("click", () => void selectSession(session));
      attention.appendChild(button);
    }
  }

  function renderSessions() {
    const q = sessionSearch.value.trim().toLowerCase();
    const sorted = sortSessions(sessions, sessionSortMode, sessionMessageCounts)
      .filter(session =>
        !q ||
        (session.title || "").toLowerCase().includes(q) ||
        sessionLabel(session).toLowerCase().includes(q) ||
        session.id.toLowerCase().includes(q)
      )
      .slice(0, 80);

    sessionsEl.replaceChildren();

    if (!sorted.length) {
      const empty = document.createElement("div");
      empty.className = "ocx-empty";
      empty.textContent = q ? t("opencode.sessions.noMatches")
        : sessionListStatus === "offline" ? t("opencode.sessions.offlineEmpty")
        : sessionListStatus === "loading" ? t("opencode.sidebar.connecting")
        : sessionListStatus === "error" ? t("opencode.sessions.errorEmpty")
        : t("opencode.sessions.noneEmpty");
      if (!q && sessionListStatus === "error") {
        sessionsEl.appendChild(createHistoryRetryNotice(document, {
          className: "ocx-history-retry",
          message: t("chat.history.listLoadFailed"),
          retryLabel: t("common.retry"),
          onRetry: async () => { await loadSessions(); }
        }));
      } else sessionsEl.appendChild(empty);
      return;
    }

    for (const session of sorted) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ocx-session-row";
      if (session.id === activeSession?.id) button.classList.add("active");

      const copy = document.createElement("span");
      copy.className = "ocx-session-copy";

      const title = document.createElement("strong");
      title.textContent = sessionLabel(session);

      const meta = document.createElement("small");
      const state = sessionStates.get(session.id) || "idle";
      const count =
        sessionMessageCounts.get(session.id) ??
        session.messageCount ??
        session.messagesCount ??
        session.message_count ??
        0;
      const historyTime = Number(session.time?.updated ?? session.time?.created ?? 0);
      // Same relative format as Codex and Qwen history; exact time on hover.
      const historyLabel = historyTime ? formatRelativeTime(historyTime) : "";
      meta.textContent = [
        state === "idle" ? "" : localizedStateLabel(state),
        count ? t("opencode.sessions.messageCount", { count: formatNumber(count) }) : "",
        historyLabel
      ].filter(Boolean).join(" · ");
      if (historyTime) meta.title = formatDateTime(historyTime);

      copy.append(title, meta);

      const dot = document.createElement("span");
      dot.className = "ocx-session-dot";
      dot.textContent = stateGlyph(state);
      dot.dataset.state = state;

      button.append(copy, dot);
      button.addEventListener("click", () => void selectSession(session));
      sessionsEl.appendChild(button);
    }
  }

  function renderCompactWelcome(title: string, subtitle: string) {
    const welcome = document.createElement("div");
    welcome.className = "ocx-welcome compact";

    const mark = document.createElement("div");
    mark.className = "ocx-mark";
    mark.textContent = ">";

    const heading = document.createElement("h2");
    heading.textContent = title;

    const description = document.createElement("p");
    description.textContent = subtitle;

    welcome.append(mark, heading, description);
    transcript.replaceChildren(welcome);
  }

  function addMetaLine(text: string) {
    const row = document.createElement("div");
    row.className = "ocx-meta-line";
    row.textContent = text;
    transcript.appendChild(row);
    trimTranscript();
    return row;
  }

  function addUserMessage(text: string) {
    transcript.querySelector(".ocx-welcome")?.remove();
    const row = document.createElement("div");
    row.className = "ocx-message-row user";

    const prompt = document.createElement("div");
    prompt.className = "ocx-user-prompt";

    const glyph = document.createElement("span");
    glyph.textContent = "›";

    const body = document.createElement("div");
    body.textContent = text;

    prompt.append(glyph, body);
    row.appendChild(prompt);
    transcript.appendChild(row);
    trimTranscript();
  }

  async function copyAssistantCode(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const helper = document.createElement("textarea");
      helper.value = text;
      helper.style.position = "fixed";
      helper.style.opacity = "0";
      document.body.appendChild(helper);
      try {
        helper.select();
        if (!document.execCommand("copy")) {
          showToast(t("opencode.code.copyFailed"));
          return;
        }
      } catch {
        showToast(t("opencode.code.copyFailed"));
        return;
      } finally {
        helper.remove();
      }
    }
    showToast(t("opencode.code.copied"));
  }

  function setAssistantText(body: HTMLElement, text: string) {
    assistantText.set(body, text);
    body.dataset.assistantText = "true";
    renderChatMarkdown(body, text, source => void copyAssistantCode(source));
  }

  function mergeAssistantText(body: HTMLElement, event: { text?: unknown; delta?: unknown }) {
    setAssistantText(body, mergeOpenCodeStreamText(assistantText.get(body), event));
  }

  function addAssistantText(text: string) {
    if (!text.trim()) return;
    transcript.querySelector(".ocx-welcome")?.remove();

    const row = document.createElement("div");
    row.className = "ocx-message-row assistant";

    const body = document.createElement("div");
    body.className = "ocx-assistant-text";
    setAssistantText(body, text);

    row.appendChild(body);
    transcript.appendChild(row);
    trimTranscript();
  }

  function addToolPart(part: Json) {
    transcript.querySelector(".ocx-welcome")?.remove();

    const details = document.createElement("details");
    details.className = `ocx-tool-card ${String(part?.state?.status || "pending")}`;

    const summary = document.createElement("summary");
    summary.textContent = localizedToolStateSummary(part);

    const content = document.createElement("div");
    content.className = "ocx-tool-content";

    const state = part?.state ?? {};
    const input = state?.input;
    const result =
      state?.result ??
      state?.structured ??
      state?.error ??
      state?.content ??
      null;

    function appendPayload(label: string, value: Json) {
      const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      const block = document.createElement("section");
      block.className = "ocx-tool-block";

      const toolbar = document.createElement("div");
      toolbar.className = "ocx-tool-toolbar";

      const payloadLabel = document.createElement("span");
      payloadLabel.className = "ocx-tool-label";
      payloadLabel.textContent = label;

      const actions = document.createElement("span");
      actions.className = "ocx-tool-actions";

      const wrap = document.createElement("button");
      wrap.type = "button";
      wrap.textContent = t("opencode.tool.noWrap");
      wrap.setAttribute("aria-pressed", "false");

      const copy = document.createElement("button");
      copy.type = "button";
      copy.textContent = t("common.copy");

      const pre = document.createElement("pre");
      pre.textContent = text;

      wrap.addEventListener("click", () => {
        const nowrap = pre.classList.toggle("nowrap");
        wrap.textContent = nowrap ? t("opencode.tool.wrap") : t("opencode.tool.noWrap");
        wrap.setAttribute("aria-pressed", String(nowrap));
      });

      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(text);
          copy.textContent = t("common.copied");
        } catch {
          const helper = document.createElement("textarea");
          helper.value = text;
          helper.style.position = "fixed";
          helper.style.opacity = "0";
          document.body.appendChild(helper);
          helper.select();
          document.execCommand("copy");
          helper.remove();
          copy.textContent = t("common.copied");
        }
        window.setTimeout(() => {
          copy.textContent = t("common.copy");
        }, 1200);
      });

      actions.append(wrap, copy);
      toolbar.append(payloadLabel, actions);
      block.append(toolbar, pre);
      content.appendChild(block);
    }

    if (input !== undefined) appendPayload(t("opencode.tool.inputLabel"), input);
    if (result !== null && result !== undefined) appendPayload(t("opencode.tool.outputLabel"), result);

    details.append(summary, content);
    transcript.appendChild(details);
    trimTranscript();
  }

  function addReasoning(text: string) {
    if (!text.trim()) return;
    const details = document.createElement("details");
    details.className = "ocx-reasoning";

    const summary = document.createElement("summary");
    summary.textContent = t("opencode.reasoning.thinking");

    const body = document.createElement("div");
    body.textContent = text;

    details.append(summary, body);
    transcript.appendChild(details);
    trimTranscript();
  }

  function streamKey(data: Json) {
    const part = data?.part ?? data;
    const messageID =
      part?.assistantMessageID ??
      part?.messageID ??
      data?.assistantMessageID ??
      data?.messageID ??
      "assistant";
    const partID =
      part?.id ??
      part?.partID ??
      data?.partID ??
      data?.ordinal ??
      0;
    return `${String(messageID)}:${String(partID)}`;
  }

  const LIVE_STREAM_PROTECTION_LIMIT = 16;

  function retireLiveStream(key: string) {
    liveText.delete(key);
    liveReasoning.delete(key);
    livePartKinds.delete(key);
  }

  function boundLiveStreams() {
    const keys = [...new Set([...liveText.keys(), ...liveReasoning.keys()])];
    const excess = Math.max(0, keys.length - LIVE_STREAM_PROTECTION_LIMIT);
    for (const key of keys.slice(0, excess)) retireLiveStream(key);
    trimTranscript();
  }

  function ensureLiveText(data: Json) {
    const key = streamKey(data);
    const existing = liveText.get(key);
    if (existing) {
      liveText.delete(key);
      liveText.set(key, existing);
      return existing;
    }

    transcript.querySelector(".ocx-welcome")?.remove();

    const row = document.createElement("div");
    row.className = "ocx-message-row assistant live";

    const body = document.createElement("div");
    body.className = "ocx-assistant-text";
    setAssistantText(body, "");

    row.appendChild(body);
    transcript.appendChild(row);
    liveText.set(key, body);
    boundLiveStreams();
    followLatest();
    return body;
  }

  function ensureLiveReasoning(data: Json) {
    const key = streamKey(data);
    const existing = liveReasoning.get(key);
    if (existing) {
      liveReasoning.delete(key);
      liveReasoning.set(key, existing);
      return existing;
    }

    const details = document.createElement("details");
    details.className = "ocx-reasoning";
    details.open = true;

    const summary = document.createElement("summary");
    summary.textContent = t("opencode.reasoning.thinking");

    const body = document.createElement("div");
    body.textContent = "";

    details.append(summary, body);
    transcript.appendChild(details);
    liveReasoning.set(key, body);
    boundLiveStreams();
    followLatest();
    return body;
  }

  function clearLiveStreams() {
    liveText.clear();
    liveReasoning.clear();
    livePartKinds.clear();
  }

  function renderMessage(message: Json) {
    if (!message) return;

    if (message.type === "user") {
      noteFirstPrompt(String(message.text || ""));
      addUserMessage(String(message.text || ""));
      return;
    }

    if (message.type === "assistant") {
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part?.type === "text") addAssistantText(String(part.text || ""));
        else if (part?.type === "reasoning") addReasoning(String(part.text || ""));
        else if (part?.type === "tool") addToolPart(part);
      }

      if (message.error?.message) {
        addMetaLine(t("opencode.transcript.errorLine", { message: translateServerMessage(String(message.error.message)) }));
      }

      const footerBits: string[] = [];
      if (message.agent) footerBits.push(String(message.agent));
      const modelID = message.model?.id ?? message.model?.modelID;
      if (modelID) footerBits.push(String(modelID));
      if (Number.isFinite(message.cost) && message.cost > 0) {
        footerBits.push(`$${Number(message.cost).toFixed(4)}`);
      }
      if (footerBits.length) addMetaLine(footerBits.join(" · "));
      return;
    }

    if (message.type === "shell") {
      addToolPart({
        name: "shell",
        state: {
          status: message.time?.completed ? "completed" : "running",
          input: { command: message.command },
          result: message.output
        }
      });
      return;
    }

    if (message.type === "agent-switched") {
      addMetaLine(t("opencode.transcript.agentSwitched", { agent: message.agent }));
      return;
    }

    if (message.type === "model-switched") {
      addMetaLine(
        t("opencode.transcript.modelSwitched", {
          model: message.model?.modelID || message.model?.id || t("common.unknown")
        })
      );
      return;
    }

    if (message.type === "compaction") {
      addMetaLine(t("opencode.transcript.compacted"));
      return;
    }
  }

  // Keeps the session selected and offers a manual re-read of its history.
  // After a session switch the previous session's messages are removed, so they
  // are neither shown nor copied as if they belonged to the new session.
  function showContextLoadFailure(sessionId: string) {
    if (unloadedSwitchSessionId === sessionId) {
      transcript.replaceChildren();
      clearLiveStreams();
    } else {
      transcript.querySelector("[data-history-retry]")?.remove();
    }
    transcript.appendChild(createHistoryRetryNotice(document, {
      className: "ocx-history-retry",
      message: t("chat.history.loadFailed"),
      retryLabel: t("common.retry"),
      onRetry: async () => {
        if (activeSession?.id !== sessionId) return;
        try {
          await loadContext();
          await recoverExecutionState();
        } catch (error) {
          showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error)));
        }
      }
    }));
    followLatest();
  }

  function isAbortError(error: unknown) {
    return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
  }

  async function loadContext() {
    if (!activeSession) return;

    // Several callers (send fallback poll, idle refresh, session switch) load
    // context concurrently. Only the newest request may render; otherwise an
    // older response fetched before the reply was persisted wipes it.
    contextAbortController?.abort();
    const controller = new AbortController();
    contextAbortController = controller;
    const request = contextRequests.begin();
    const sessionId = activeSession.id;
    let messages: Json[];
    try {
      messages = await api<Json[]>(
        `/session/${encodeURIComponent(sessionId)}/context`,
        { signal: controller.signal }
      );
    } catch (error) {
      if (isAbortError(error)) return;
      if (contextRequests.isCurrent(request) && activeSession?.id === sessionId) {
        showContextLoadFailure(sessionId);
      }
      throw error;
    } finally {
      if (contextAbortController === controller) contextAbortController = null;
    }
    if (!contextRequests.isCurrent(request) || activeSession?.id !== sessionId) return;
    const list = Array.isArray(messages) ? messages : [];

    // Only the idle of the latest turn counts: the previous turn's idle used
    // to end a just-sent run, which stopped the fallback poll before the reply.
    const turnIdle = latestTurnIdle(list);
    contextTurnIdle = Boolean(turnIdle);
    contextExecutionState = turnIdle ? openCodeIdleOutcomeToExecutionState(turnIdle?.outcome) : null;
    if (turnIdle && awaitingReply?.sessionId === sessionId) awaitingReply = null;

    sessionMessageCounts.set(activeSession.id, countTranscriptMessages(list));
    if (contextExecutionState) sessionStates.set(activeSession.id, contextExecutionState);
    renderSessions();
    renderAttention();

    transcript.replaceChildren();
    clearLiveStreams();
    unloadedSwitchSessionId = null;

    const knewPrompt = sessionFirstPrompts.has(activeSession.id);
    for (const message of list) {
      renderMessage(message);
    }
    if (!knewPrompt && sessionFirstPrompts.has(activeSession.id)) syncSessionLabels();

    if (!transcript.childElementCount) {
      renderCompactWelcome(sessionLabel(activeSession), t("opencode.welcome.sessionSubtitle"));
    }

    followLatest();
  }

  async function loadLocation() {
    try {
      const value = await api<Json>("/location");
      directory = String(value?.directory || value?.location?.directory || "");
      sidebarDirectory.textContent = directory || t("opencode.sidebar.directoryFallback");
      sidebarDirectory.title = directory || "";
    } catch {
      // The UI remains usable even if location metadata is unavailable.
    }
  }

  function revalidateSelectedModel(): boolean {
    if (!selectedModel || providers.length === 0) return true;
    const result = validateSelectedOpenCodeModel(selectedModel, {
      providers,
      connected: [...connectedProviders]
    });
    if (result.valid) return true;
    const invalidLabel = `${selectedModel.providerID}/${selectedModel.modelID}`;
    selectedModel = null;
    localStorage.removeItem("opencode-pocket-model");
    showToast(`Model unavailable (${invalidLabel}): ${result.reason}`);
    return false;
  }

  async function loadProviders(force = false) {
    const requestGeneration = providerCatalogRequests.begin();
    const payload = await api<unknown>("/pocket/providers" + (force ? "?refresh=1" : ""));
    if (!providerCatalogRequests.isCurrent(requestGeneration)) return;

    const catalog = normalizeOpenCodeProviderCatalog(payload);
    providers = catalog.providers as OpenCodeProvider[];
    providerDefaults = catalog.defaults;
    connectedProviders = new Set(catalog.connected);

    const hadSelectedModel = Boolean(selectedModel);
    const modelValid = revalidateSelectedModel();
    if (!hadSelectedModel && modelValid && !selectedModel) {
      const provider =
        providers.find(item => connectedProviders.has(item.id)) ??
        providers[0];
      if (provider) {
        const models = normalizeModels(provider);
        const modelID =
          providerDefaults[provider.id] ||
          models[0]?.id;
        if (modelID) {
          selectedModel = { providerID: provider.id, modelID };
        }
      }
    }

    updateContextUI();
    if (runtimePickerVisible) paintRuntimePicker();
  }

  function ensureProviderRefresh() {
    if (providerRefreshTimer !== null) return;
    providerRefreshTimer = window.setInterval(() => {
      if (!online) return;
      void loadProviders(true).catch(() => {});
    }, PROVIDER_REFRESH_MS);
  }

  function stopProviderRefresh() {
    if (providerRefreshTimer === null) return;
    window.clearInterval(providerRefreshTimer);
    providerRefreshTimer = null;
  }

  async function loadAgents() {
    const data = await api<OpenCodeAgent[]>("/agent");
    agents = (Array.isArray(data) ? data : []).filter(agent => !agent.hidden);

    if (!agents.some(agent => agent.id === selectedAgent)) {
      selectedAgent =
        agents.find(agent => agent.id === "build")?.id ||
        agents.find(agent => agent.mode === "primary" || agent.mode === "all")?.id ||
        agents[0]?.id ||
        "build";
    }

    localStorage.setItem("opencode-pocket-opencode-agent", selectedAgent);
    updateContextUI();
  }

  async function loadCommands() {
    let native: OpenCodeCommand[] = [];
    try {
      const data = await api<OpenCodeCommand[]>("/command");
      native = Array.isArray(data) ? data : [];
    } catch {
      native = [];
    }

    try {
      const payload = await devmoterApi<{ commands?: Array<{ name: string; description?: string; template?: string; kind?: string }> }>(
        "/api/user-automation/slash"
      );
      const nativeNames = new Set(native.map(command => command.name.toLowerCase()));
      const custom = (payload.commands || [])
        .filter(command => command.kind === "prompt" && !nativeNames.has(String(command.name || "").toLowerCase()))
        .map(command => ({
          name: String(command.name),
          description: command.description || t("opencode.commands.customDesc"),
          template: command.template || "",
          devmoterCustom: true
        }));
      commands = [...native, ...custom];
    } catch {
      commands = native;
    }
  }

  async function loadSkills() {
    try {
      const data = await api<OpenCodeSkill[]>("/skill");
      skills = Array.isArray(data) ? data : [];
    } catch {
      skills = [];
    }
  }

  async function restoreSavedSession(sessionId: string) {
    try {
      const raw = await api<Json>("/session/" + encodeURIComponent(sessionId));
      const session = (raw?.data && typeof raw.data === "object" ? raw.data : raw) as OpenCodeSession;
      if (!session?.id) throw new Error(t("opencode.sessions.savedUnavailable"));
      if (!sessions.some(item => item.id === session.id)) sessions.unshift(session);
      await selectSession(session);
      return true;
    } catch (error) {
      sessionTitle.textContent = t("opencode.sessions.recoveryTitle");
      setActivity(t("opencode.activity.reconnecting"), "reconnecting");
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.sessions.restoreFailed"));
      return false;
    }
  }

  // A draft in the composer while no conversation is open belongs to a new
  // chat: a later list load (retry, periodic refresh) must not open the saved
  // conversation under it. A draft restored from storage at load, left as it
  // was, is the saved conversation's own draft, so it keeps that conversation.
  const draftAtLoad = promptInput.value;
  function draftStartedWithoutConversation() {
    const text = promptInput.value;
    return (Boolean(text.trim()) && text !== draftAtLoad) || pendingAttachments.length > 0 || selectedContextRefs.length > 0;
  }

  async function loadSessions() {
    const requestGeneration = sessionListRequests.begin();
    latestSessionListRequest = requestGeneration;
    let data: OpenCodeSession[];
    try {
      data = await api<OpenCodeSession[]>("/session?limit=80&order=desc");
    } catch (error) {
      if (sessionListRequests.isCurrent(requestGeneration)) {
        sessionListStatus = online ? "error" : "offline";
        renderSessions();
        showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.sessions.historyLoadFailed"));
      }
      return false;
    }
    if (!sessionListRequests.isCurrent(requestGeneration)) return false;
    try {
      sessions = normalizeOpenCodeSessionList(data) as OpenCodeSession[];
    } catch {
      sessionListStatus = "error";
      renderSessions();
      showToast(t("opencode.sessions.historyInvalid"));
      return false;
    }

    try {
      const payload = await api<Json>("/session/active");
      const activeMap =
        payload?.data && typeof payload.data === "object"
          ? payload.data
          : payload;
      const activeIds = new Set(
        activeMap && typeof activeMap === "object" ? Object.keys(activeMap) : []
      );
      for (const session of sessions) {
        if (sessionStates.get(session.id) === "running" && !activeIds.has(session.id)) {
          sessionStates.set(session.id, "idle");
        }
      }
      for (const id of activeIds) sessionStates.set(id, "running");
    } catch {
      // Session list still renders when the active-session probe is unavailable.
    }
    if (!sessionListRequests.isCurrent(requestGeneration)) return false;

    if (activeSession) {
      const fresh = sessions.find(session => session.id === activeSession?.id);
      if (fresh) {
        activeSession = fresh;

        if (fresh.agent) {
          selectedAgent = fresh.agent;
          localStorage.setItem("opencode-pocket-opencode-agent", selectedAgent);
        }

        if (fresh.model?.providerID && (fresh.model?.modelID || fresh.model?.id)) {
          selectedModel = {
            providerID: String(fresh.model.providerID),
            modelID: String(fresh.model.modelID || fresh.model.id)
          };
          localStorage.setItem("opencode-pocket-model", JSON.stringify(selectedModel));
        }

        sessionTitle.textContent = sessionLabel(fresh);
        updateContextUI();
      } else {
        // The session list may lag a just-created or long-running session.
        // Keep the identity and try the canonical session endpoint before
        // treating it as unavailable.
        await restoreSavedSession(activeSession.id);
      }
    }

    if (!sessionListRequests.isCurrent(requestGeneration)) return false;
    sessionListStatus = "ready";
    renderSessions();
    renderAttention();

    if (!activeSession && !draftStartedWithoutConversation()) {
      const saved = localStorage.getItem("opencode-pocket-opencode-session");
      const target = sessions.find(session => session.id === saved);
      if (target) await selectSession(target);
      else if (saved) await restoreSavedSession(saved);
    }
    return true;
  }

  async function syncPendingPermission() {
    if (!activeSession) {
      permissionRequests.begin();
      pendingPermission = null;
      renderPermission();
      return;
    }

    const request = permissionRequests.begin();
    const sessionId = activeSession.id;
    try {
      const data = await api<PendingPermission[]>(
        `/session/${encodeURIComponent(sessionId)}/permission`
      );
      if (!permissionRequests.isCurrent(request) || activeSession?.id !== sessionId) return;
      const next = (Array.isArray(data) ? data : [])[0] ?? null;
      if (next) await prepareOpenCodePermission(next);
      else {
        pendingPermission = null;
        pendingPermissionSafety = "";
        renderPermission();
      }
    } catch {
      // Event stream remains the primary live source.
    }
  }

  async function syncPendingQuestion() {
    if (!activeSession) {
      questionRequests.begin();
      pendingQuestion = null;
      renderQuestion();
      return;
    }

    const request = questionRequests.begin();
    const sessionId = activeSession.id;
    try {
      const data = await api<PendingQuestion[]>(
        `/session/${encodeURIComponent(sessionId)}/question`
      );
      if (!questionRequests.isCurrent(request) || activeSession?.id !== sessionId) return;
      pendingQuestion = (Array.isArray(data) ? data : [])[0] ?? null;
      renderQuestion();
    } catch {
      // Ignore temporary question lookup failure.
    }
  }

  async function recoverExecutionState() {
    if (!activeSession) {
      executionStateRequests.begin();
      setExecutionState(online ? "idle" : "offline");
      return;
    }

    if (pendingPermission) {
      setExecutionState("waiting_for_approval");
      return;
    }

    if (pendingQuestion) {
      setExecutionState("waiting_for_input");
      return;
    }

    const request = executionStateRequests.begin();
    const sessionId = activeSession.id;
    try {
      const payload = await api<Json>("/session/active");
      if (!executionStateRequests.isCurrent(request) || activeSession?.id !== sessionId) return;
      const active =
        payload?.data && typeof payload.data === "object"
          ? payload.data
          : payload;

      const busy = Boolean(active && typeof active === "object" && active[sessionId]);
      if (shouldKeepAwaitingReply({
        awaitingUntil: awaitingReply?.sessionId === sessionId ? awaitingReply.until : NaN,
        now: Date.now(),
        turnIdle: contextTurnIdle,
        busy
      })) {
        setExecutionState("running");
        return;
      }
      if (awaitingReply?.sessionId === sessionId) awaitingReply = null;

      setExecutionState(contextExecutionState ?? "idle");
    } catch {
      // Preserve the current state if the recovery probe itself fails.
    }
  }

  async function selectSession(session: OpenCodeSession) {
    const selectionRequest = sessionSelectionRequests.begin();
    const sessionId = session.id;
    if (activeSession?.id !== sessionId) unloadedSwitchSessionId = sessionId;
    activeSession = session;
    localStorage.setItem("opencode-pocket-opencode-session", sessionId);

    if (session.agent) {
      selectedAgent = session.agent;
      localStorage.setItem("opencode-pocket-opencode-agent", selectedAgent);
    }

    if (session.model?.providerID && (session.model?.modelID || session.model?.id)) {
      selectedModel = {
        providerID: String(session.model.providerID),
        modelID: String(session.model.modelID || session.model.id)
      };
      localStorage.setItem("opencode-pocket-model", JSON.stringify(selectedModel));
    }
    revalidateSelectedModel();

    sessionTitle.textContent = sessionLabel(session);
    sidebarDirectory.textContent = sessionDirectory(session) || directory || t("opencode.sidebar.directoryFallback");
    sidebarDirectory.title = sessionDirectory(session) || directory || "";
    updateContextUI();
    renderSessions();
    closeSidebar();
    setActivity(t("opencode.activity.loading"), "loading");

    try {
      followsBottom = true;
      await Promise.all([
        loadContext(),
        syncPendingPermission(),
        syncPendingQuestion()
      ]);
      if (!sessionSelectionRequests.isCurrent(selectionRequest) || activeSession?.id !== sessionId) return;
      await recoverExecutionState();
    } catch (error) {
      if (isAbortError(error) || !sessionSelectionRequests.isCurrent(selectionRequest) || activeSession?.id !== sessionId) return;
      setActivity(t("opencode.activity.error"), "failed");
      showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error)));
    }
  }

  function createSession(): Promise<string | null> {
    if (createSessionPromise) return createSessionPromise;
    newSessionSide.disabled = true;
    newSessionTop.disabled = true;
    createSessionPromise = createSessionUnlocked().finally(() => {
      createSessionPromise = null;
      newSessionSide.disabled = !online;
      newSessionTop.disabled = !online;
    });
    return createSessionPromise;
  }

  async function createSessionUnlocked() {
    setActivity(t("opencode.activity.creating"), "creating");

    try {
      const body: Json = {};

      if (selectedAgent) body.agent = selectedAgent;
      if (selectedModel) {
        body.model = {
          id: selectedModel.modelID,
          providerID: selectedModel.providerID
        };
      }

      const session = await api<OpenCodeSession>("/session", {
        method: "POST",
        headers: {
          "x-pocket-agent-mode": agentModeFor(selectedAgent)
        },
        body: JSON.stringify(body)
      });

      if (!session?.id) throw new Error(t("opencode.sessions.missingId"));

      sessions.unshift(session);
      activeSession = session;
      localStorage.setItem("opencode-pocket-opencode-session", session.id);

      sessionTitle.textContent = sessionLabel(session);
      updateContextUI();
      renderSessions();

      renderCompactWelcome(
        t("opencode.sessions.newTitle"),
        agentModeFor(selectedAgent) === "plan"
          ? t("opencode.sessions.planActive")
          : t("opencode.sessions.buildActive")
      );

      setExecutionState("idle");
      closeSidebar();
      return session.id;
    } catch (error) {
      setActivity(t("opencode.activity.error"), "error");
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.sessions.createFailed"));
      return null;
    }
  }

  async function switchAgent(agentID: string) {
    if (isExecutionActive(executionState)) {
      showToast(t("opencode.run.waitFinish"));
      return;
    }

    const previous = selectedAgent;
    selectedAgent = agentID;
    localStorage.setItem("opencode-pocket-opencode-agent", agentID);
    updateContextUI();

    try {
      if (activeSession) {
        await api(
          `/session/${encodeURIComponent(activeSession.id)}/agent`,
          {
            method: "POST",
            headers: {
              "x-pocket-agent-mode": agentModeFor(agentID)
            },
            body: JSON.stringify({ agent: agentID })
          }
        );
        activeSession.agent = agentID;
      }
      showToast(t("opencode.agent.switched", { agent: agentID }));
    } catch (error) {
      selectedAgent = previous;
      updateContextUI();
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.agent.switchFailed"));
      throw error;
    }
  }

  async function switchModel(model: { providerID: string; modelID: string }) {
    if (isExecutionActive(executionState)) {
      showToast(t("opencode.run.waitFinish"));
      return;
    }

    const previous = selectedModel;
    const previousStoredModel = localStorage.getItem("opencode-pocket-model");
    selectedModel = model;
    localStorage.setItem("opencode-pocket-model", JSON.stringify(model));
    updateContextUI();

    try {
      if (activeSession) {
        await api(
          `/session/${encodeURIComponent(activeSession.id)}/model`,
          {
            method: "POST",
            body: JSON.stringify({
              model: {
                id: model.modelID,
                providerID: model.providerID
              }
            })
          }
        );
        activeSession.model = {
          providerID: model.providerID,
          modelID: model.modelID
        };
      }
      showToast(t("opencode.model.switched", { model: currentModelName() }));
    } catch (error) {
      selectedModel = previous;
      if (previousStoredModel === null) {
        localStorage.removeItem("opencode-pocket-model");
      } else {
        localStorage.setItem("opencode-pocket-model", previousStoredModel);
      }
      updateContextUI();
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.model.switchFailed"));
      throw error;
    }
  }

  async function setMode(mode: AgentMode) {
    const target =
      agents.find(agent => agent.id === mode)?.id ||
      (mode === "build"
        ? agents.find(agent => agent.mode === "primary" || agent.mode === "all")?.id
        : undefined);

    if (!target) {
      showToast(t("opencode.agent.modeUnavailable", { mode }));
      return;
    }

    await switchAgent(target);
  }

  function renderSlashPalette(query = "") {
    const normalized = query.replace(/^\//, "").trim().toLowerCase().split(/\s+/, 1)[0];
    const items = commands
      .filter(command =>
        !normalized ||
        command.name.toLowerCase().includes(normalized) ||
        (command.description || "").toLowerCase().includes(normalized)
      )
      .slice(0, 8);

    slashPalette.replaceChildren();

    if (!items.length) {
      slashPalette.classList.add("hidden");
      return;
    }

    for (const command of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ocx-command-row";

      const name = document.createElement("strong");
      name.textContent = `/${command.name}`;

      const description = document.createElement("span");
      description.textContent = command.description || t("opencode.commands.opencodeDesc");

      button.append(name, description);
      button.addEventListener("click", () => void applyCommand(command));
      slashPalette.appendChild(button);
    }

    slashPalette.classList.remove("hidden");
  }

  async function applyCommand(command: OpenCodeCommand) {
    try {
      if (command.agent) {
        await switchAgent(command.agent);
      }

      if (command.model?.providerID && command.model?.modelID) {
        await switchModel({
          providerID: command.model.providerID,
          modelID: command.model.modelID
        });
      }
    } catch {
      return;
    }

    if (command.devmoterCustom) {
      try {
        const current = promptInput.value.trim();
        const args = current.match(/^\/[a-z][a-z0-9-]*(?:\s+([\s\S]*))?$/i)?.[1] || "";
        const resolved = await devmoterApi<{ prompt?: string }>("/api/user-automation/slash/resolve", {
          method: "POST",
          body: JSON.stringify({ input: "/" + command.name + (args ? " " + args : "") })
        });
        promptInput.value = resolved.prompt || command.template || `/${command.name}`;
      } catch (error) {
        showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.commands.customFailed"));
        return;
      }
    } else {
      promptInput.value = command.template || `/${command.name}`;
    }
    updateContextUI();
    resizeComposer();
    slashPalette.classList.add("hidden");
    promptInput.focus();
  }

  function projectContextToken() {
    const cursor = promptInput.selectionStart ?? promptInput.value.length;
    const prefix = promptInput.value.slice(0, cursor);
    const match = prefix.match(/(?:^|\s)@([^\s@]*)$/);
    if (!match) return null;
    const raw = match[0];
    const at = raw.lastIndexOf("@");
    return {
      query: match[1] || "",
      start: cursor - raw.length + at,
      end: cursor
    };
  }

  function hideProjectContextPalette() {
    contextPalette.classList.add("hidden");
    contextPalette.replaceChildren();
  }

  async function projectContextApi<T = Json>(
    projectId: string,
    suffix: string,
    init: RequestInit = {}
  ): Promise<T> {
    const method = String(init.method || "GET").toUpperCase();
    const headers = new Headers(init.headers || {});
    if (init.body && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    if (method !== "GET" && method !== "HEAD" && !headers.has("x-pocket-operation-id")) {
      headers.set("x-pocket-operation-id", operationId());
    }

    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/context${suffix}`,
      {
        ...init,
        headers,
        cache: method === "GET" ? "no-store" : undefined
      }
    );
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload?.error
          ? translateServerMessage(String(payload.error))
          : t("opencode.errors.contextHttpError", { status: formatNumber(res.status) })
      );
    }
    return payload as T;
  }

  async function updateProjectContextSuggestions() {
    const token = projectContextToken();
    const projectId = localStorage.getItem("opencode-pocket-project");
    if (!token || !projectId) {
      hideProjectContextPalette();
      return;
    }

    const serial = ++contextRequestSerial;
    try {
      const payload = await projectContextApi<{
        entries?: Array<{
          path: string;
          kind: "file" | "folder";
          size?: number | null;
        }>;
      }>(projectId, "?q=" + encodeURIComponent(token.query));
      if (serial !== contextRequestSerial) return;

      const entries = (payload.entries ?? []).slice(0, 10);
      contextPalette.replaceChildren();
      if (!entries.length) {
        hideProjectContextPalette();
        return;
      }

      for (const entry of entries) {
        const option = document.createElement("button");
        option.type = "button";
        option.className = "ocx-command-row";
        option.setAttribute("role", "option");
        const name = document.createElement("strong");
        const detail = document.createElement("span");
        name.textContent = "@" + entry.path;
        detail.textContent = entry.kind === "folder"
          ? t("opencode.context.folderSummary")
          : t("opencode.context.fileBytes", {
              bytes: entry.size == null ? "?" : formatNumber(Number(entry.size))
            });
        option.append(name, detail);
        option.addEventListener("click", () => {
          const current = projectContextToken();
          if (!current) return;
          promptInput.setRangeText(
            "@" + entry.path + " ",
            current.start,
            current.end,
            "end"
          );
          selectedContextRefs = [
            ...selectedContextRefs.filter(item => item.path !== entry.path),
            { path: entry.path, kind: entry.kind }
          ].slice(-16);
          hideProjectContextPalette();
          resizeComposer();
          promptInput.focus();
        });
        contextPalette.appendChild(option);
      }
      contextPalette.classList.remove("hidden");
    } catch {
      hideProjectContextPalette();
    }
  }

  async function resolveProjectContext(text: string) {
    const projectId = localStorage.getItem("opencode-pocket-project");
    if (!projectId) return "";

    const references = selectedContextRefs
      .filter(ref => text.includes("@" + ref.path))
      .slice(0, 16);
    if (!references.length) return "";

    const payload = await projectContextApi<{
      items?: Array<{ path: string; content: string }>;
      truncated?: boolean;
    }>(projectId, "/resolve", {
      method: "POST",
      body: JSON.stringify({ references })
    });

    const sections = (payload.items ?? []).map(
      item => "--- @" + item.path + " ---\n" + item.content
    );
    if (payload.truncated) {
      sections.push("[Context expansion was truncated by DevMoter safety limits.]");
    }
    return sections.join("\n\n");
  }

  async function sendMessage() {
    if (submitInFlight) return;
    submitInFlight = true;
    send.disabled = true;
    try {
      await sendMessageUnlocked();
    } finally {
      submitInFlight = false;
      send.disabled = !online || executionState === "reconnecting";
    }
  }

  async function sendMessageUnlocked() {
    if (drafts.sync()) {
      showToast(t("chat.draft.projectSwitched"));
      return;
    }
    const text = promptInput.value.trim();
    if (!text && !pendingAttachments.length) return;

    if (text) {
      try {
        const guard = await runPreExecutionGuard(text);
        if (guard.decision === "block") {
          showToast(t("opencode.send.guardBlocked", { message: translateServerMessage(guardMessage(guard)) }));
          return;
        }
        if (
          guard.decision === "warn" &&
          !window.confirm(t("opencode.send.guardConfirm", { message: translateServerMessage(guardMessage(guard)) }))
        ) return;
      } catch {
        showToast(t("opencode.send.guardUnavailable"));
        return;
      }
    }

    if (pendingAttachments.some(item => item.kind === "image")) {
      const provider = selectedModel ? providers.find(item => item.id === selectedModel?.providerID) : null;
      const model = provider
        ? normalizeModels(provider).find(item => item.id === selectedModel?.modelID)
        : null;
      const imageStatus = openCodeModelImageInputStatus(model?.capabilities);
      if (imageStatus !== "supported") {
        const label = currentModelName();
        showToast(
          imageStatus === "unsupported"
            ? `${label} does not support image input. Switch to an image-capable model before sending.`
            : `Image input support for ${label} is unknown. Switch to an image-capable model before sending.`
        );
        return;
      }
    }

    let contextText = "";
    try {
      contextText = await resolveProjectContext(text);
    } catch (error) {
      showToast(
        t("opencode.send.contextResolveFailed", {
          error: error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error))
        })
      );
      return;
    }

    let sessionID: string | null | undefined = activeSession?.id;
    if (!sessionID) sessionID = await createSession();
    if (!sessionID) return;

    const sendableAttachments = getSendableAttachments(pendingAttachments);
    const nativeImageAttachments = sendableAttachments.filter(
      item => item.kind === "image" && Boolean(item.uploadId)
    );
    const fallbackAttachments = sendableAttachments.filter(
      item => !(item.kind === "image" && Boolean(item.uploadId))
    );
    const attachmentText = fallbackAttachments.length
      ? "\n\nAttachments:\n" + fallbackAttachments
          .map(item =>
            "- " + item.name + " (" + item.kind + "): devmoter-upload:" + item.uploadId
          )
          .join("\n")
      : "";
    const contextBlock = contextText
      ? "\n\n[Project context resolved by DevMoter]\n" + contextText
      : "";
    const promptText = (text + contextBlock + attachmentText).trim();
    const displayAttachmentText = sendableAttachments.length
      ? `\n\n${t("opencode.send.attachmentsLabel")}\n` + sendableAttachments
          .map(item => {
            const kindLabel = item.kind === "image"
              ? t("codex.threads.imageLabel")
              : item.kind === "file"
                ? t("codex.threads.fileLabel")
                : item.kind;
            return `- ${item.name} (${kindLabel})`;
          })
          .join("\n")
      : "";
    followsBottom = true;
    const firstPrompt = noteFirstPrompt(text);
    addUserMessage((text + displayAttachmentText).trim());
    if (firstPrompt) syncSessionLabels();
    followLatest();

    const savedText = promptInput.value;
    const savedAttachments = pendingAttachments.map(item => ({ ...item }));
    const savedContextRefs = [...selectedContextRefs];
    drafts.capture();
    hideProjectContextPalette();
    slashPalette.classList.add("hidden");
    setSubmissionState("sending");

    const confirmedSessionModel =
      activeSession?.model?.providerID && (activeSession.model.modelID || activeSession.model.id)
        ? {
            providerID: activeSession.model.providerID,
            modelID: activeSession.model.modelID || activeSession.model.id
          }
        : null;
    const modelToSend = selectedModel || confirmedSessionModel;

    const modelKey =
      typeof modelToSend === "string"
        ? modelToSend
        : modelToSend
          ? `${modelToSend.providerID}/${modelToSend.modelID ?? ""}`
          : "";
    const sendOpId = pendingPromptOperation.resolve({
      sessionId: sessionID,
      text: promptText,
      agent: selectedAgent,
      model: modelKey
    });

    try {
      const response = await api(
        `/session/${encodeURIComponent(sessionID)}/prompt`,
        {
          method: "POST",
          headers: {
            "x-pocket-agent-mode": agentModeFor(selectedAgent)
          },
          body: JSON.stringify({
            text: promptText,
            agent: selectedAgent,
            ...(modelToSend ? { model: modelToSend } : {}),
            ...(nativeImageAttachments.length
              ? {
                  attachments: nativeImageAttachments.map(item => ({
                    kind: item.kind,
                    name: item.name,
                    mime: item.type || undefined,
                    uploadId: item.uploadId || undefined
                  }))
                }
              : {})
          })
        },
        { operationId: sendOpId }
      );
      for (const attachment of savedAttachments) {
        revokeAttachmentPreview(attachment);
      }
      pendingPromptOperation.clear();
      const serverModel = response?.model;
      const serverProviderID = typeof serverModel?.providerID === "string" ? serverModel.providerID.trim() : "";
      const serverModelID = typeof (serverModel?.modelID ?? serverModel?.id) === "string"
        ? String(serverModel.modelID ?? serverModel.id).trim()
        : "";
      if (serverProviderID && serverModelID) {
        const reconciled = { providerID: serverProviderID, modelID: serverModelID };
        selectedModel = reconciled;
        if (activeSession && activeSession.id === sessionID) {
          activeSession.model = reconciled;
        }
        updateContextUI();
      }
      setSubmissionState("accepted");
      awaitingReply = { sessionId: sessionID, until: Date.now() + AWAITING_REPLY_MS };
      contextTurnIdle = false;
      if (executionState === "idle" || executionState === "completed" || executionState === "failed" || executionState === "interrupted") {
        setExecutionState("running");
      }
      if (promptInput.value === savedText) {
        promptInput.value = "";
      }
      if (
        pendingAttachments.length === savedAttachments.length &&
        pendingAttachments.every((item, index) => item.uploadId === savedAttachments[index]?.uploadId)
      ) {
        pendingAttachments = [];
      }
      if (
        selectedContextRefs.length === savedContextRefs.length &&
        selectedContextRefs.every((item, index) => item === savedContextRefs[index])
      ) {
        selectedContextRefs = [];
      }
      renderAttachments();
      resizeComposer();
      drafts.capture();
    } catch (error) {
      const outcome = classifySubmissionError(error);
      if (outcome === "unknown") {
        setSubmissionState("unknown");
        awaitingReply = { sessionId: sessionID, until: Date.now() + AWAITING_REPLY_MS };
        contextTurnIdle = false;
        void recoverExecutionState();
        showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.send.failed"));
        return;
      }
      setSubmissionState("failed");
      awaitingReply = null;
      setExecutionState("failed");
      if (!promptInput.value.trim() && pendingAttachments.length === 0 && selectedContextRefs.length === 0) {
        promptInput.value = savedText;
        pendingAttachments = savedAttachments;
        selectedContextRefs = savedContextRefs;
        renderAttachments();
        resizeComposer();
      } else {
        for (const attachment of savedAttachments) {
          revokeAttachmentPreview(attachment);
        }
      }
      drafts.capture();
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.send.failed"));
    }
  }

  function revokeAttachmentPreview(attachment: PendingAttachment) {
    if (attachment.previewUrl) {
      URL.revokeObjectURL(attachment.previewUrl);
      attachment.previewUrl = undefined;
    }
  }

  async function uploadAttachment(file: File, kind: "image" | "file", signal?: AbortSignal) {
    const limitMb = kind === "image" ? 10 : 15;
    const limit = limitMb * 1024 * 1024;
    if (file.size > limit) {
      throw new Error(t("opencode.upload.sizeExceeded", { name: file.name, limit: formatNumber(limitMb) }));
    }
    const mime = file.type || "application/octet-stream";
    const response = await fetchWithTimeout(
      (input, init) => fetch(input, init),
      "/api/codex/upload",
      {
        method: "POST",
        headers: {
          "content-type": mime,
          "x-upload-name": encodeURIComponent(file.name),
          "x-upload-type": mime,
          "x-pocket-operation-id": operationId()
        },
        body: file,
        signal
      },
      120_000,
      () => new Error(t("opencode.upload.timeout"))
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(
        payload?.error
          ? translateServerMessage(String(payload.error))
          : t("opencode.upload.httpFailed", { status: formatNumber(response.status) })
      );
    }
    return {
      id: operationId(),
      name: file.name,
      type: file.type,
      kind,
      previewUrl: kind === "image" ? URL.createObjectURL(file) : undefined,
      uploadId: String(payload.uploadId || ""),
      size: file.size
    } satisfies PendingAttachment;
  }

  function formatUploadError(error: unknown): string {
    return error instanceof Error ? translateServerMessage(error.message) : t("opencode.upload.failed");
  }

  async function retryAttachment(attachment: PendingAttachment) {
    if (!attachment.file) return;
    const controller = new AbortController();
    attachmentControllers.set(attachment.id, controller);
    try {
      await runAttachmentItem(
        attachment,
        (item, signal) => uploadAttachment(item.file!, item.kind, signal),
        { signal: controller.signal, onUpdate: () => renderAttachments(), formatError: formatUploadError }
      );
    } finally {
      attachmentControllers.delete(attachment.id);
    }
  }

  function renderAttachments() {
    attachmentStrip.replaceChildren();
    attachmentStrip.classList.toggle("hidden", pendingAttachments.length === 0);
    for (const attachment of pendingAttachments) {
      const chip = document.createElement("div");
      const status = attachment.status ?? (attachment.uploadId ? "succeeded" : "pending");
      chip.className = "ocx-attachment-chip";
      chip.dataset.status = status;
      if (attachment.kind === "image" && attachment.previewUrl) {
        const image = document.createElement("img");
        image.src = attachment.previewUrl;
        image.alt = "";
        chip.appendChild(image);
      } else {
        const icon = document.createElement("span");
        icon.textContent = "⌑";
        chip.appendChild(icon);
      }
      const name = document.createElement("span");
      name.textContent = attachment.name;
      chip.appendChild(name);

      if (status === "uploading") {
        const state = document.createElement("span");
        state.className = "ocx-attachment-status";
        state.textContent = "…";
        chip.appendChild(state);
      } else if (status === "failed" || status === "cancelled") {
        const state = document.createElement("span");
        state.className = "ocx-attachment-status";
        state.textContent = status === "failed" ? "!" : "⊘";
        if (attachment.error) state.title = attachment.error;
        chip.appendChild(state);

        if (attachment.file) {
          const retry = document.createElement("button");
          retry.type = "button";
          retry.textContent = "↻";
          retry.setAttribute("aria-label", `Retry ${attachment.name}`);
          retry.addEventListener("click", () => { void retryAttachment(attachment); });
          chip.appendChild(retry);
        }
      }

      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.addEventListener("click", () => {
        const controller = attachmentControllers.get(attachment.id);
        if (controller) {
          controller.abort();
          attachmentControllers.delete(attachment.id);
          markAttachmentCancelled(attachment);
          renderAttachments();
          return;
        }
        revokeAttachmentPreview(attachment);
        pendingAttachments = pendingAttachments.filter(item => item.id !== attachment.id);
        renderAttachments();
        if (attachment.uploadId) {
          void fetch(`/api/codex/upload/${encodeURIComponent(attachment.uploadId)}`, {
            method: "DELETE"
          }).catch(() => {});
        }
      });
      chip.appendChild(remove);
      attachmentStrip.appendChild(chip);
    }
  }

  async function addAttachments(files: FileList | File[], forceImages = false) {
    const items: PendingAttachment[] = Array.from(files).map(file => {
      const kind = forceImages || file.type.startsWith("image/") ? "image" : "file";
      return createAttachmentBatchItem({ id: operationId(), file, kind }) as PendingAttachment;
    });
    if (!items.length) return;
    pendingAttachments.push(...items);
    renderAttachments();

    const summary = await runAttachmentBatch(
      items,
      (item, signal) => uploadAttachment(item.file!, item.kind, signal),
      {
        getSignal: item => {
          const controller = new AbortController();
          attachmentControllers.set(item.id, controller);
          return controller.signal;
        },
        onUpdate: item => {
          if (item.status !== "uploading") attachmentControllers.delete(item.id);
          renderAttachments();
        },
        formatError: formatUploadError
      }
    );
    if (summary.failed > 0) {
      const firstError = items.find(item => item.status === "failed")?.error || t("opencode.upload.failed");
      showToast(
        summary.hasPartialFailure
          ? `${summary.succeeded}/${summary.total} uploaded · ${summary.failed} failed: ${firstError}`
          : firstError
      );
    }
  }

  async function interrupt() {
    if (!activeSession) return;
    awaitingReply = null;

    try {
      await api(
        `/session/${encodeURIComponent(activeSession.id)}/interrupt`,
        {
          method: "POST",
          headers: {
            "x-pocket-operation-id": `opencode-interrupt-${operationId()}`
          }
        }
      );
      setExecutionState("interrupted");
      showToast(t("opencode.interrupt.done"));
      scheduleRefresh();
    } catch (error) {
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.interrupt.failed"));
    }
  }

  function replyPermission(request: PendingPermission, decision: "once" | "always" | "reject", opId: string) {
    return api(
      `/session/${encodeURIComponent(request.sessionID)}/permission/${encodeURIComponent(request.id)}/reply`,
      {
        method: "POST",
        headers: { "x-pocket-operation-id": opId },
        body: JSON.stringify({ decision })
      }
    );
  }

  function openCodePermissionCommand(request: PendingPermission) {
    const command = request.metadata?.command;
    return typeof command === "string" ? command : "";
  }

  function openCodePermissionScope(request: PendingPermission): PermissionScope {
    const command = openCodePermissionCommand(request);
    const action = command || [
      request.action || "permission",
      ...(request.resources || []).map(value => String(value))
    ].join("|");
    return {
      backend: "opencode",
      tool: request.action || "permission",
      action,
      projectId: localStorage.getItem("opencode-pocket-project") || "",
      sessionId: request.sessionID || activeSession?.id || ""
    };
  }

  function openCodeLoopRunId(request: PendingPermission) {
    return `opencode:${request.sessionID || activeSession?.id || "global"}`;
  }

  async function prepareOpenCodePermission(request: PendingPermission) {
    const scope = openCodePermissionScope(request);
    const command = openCodePermissionCommand(request);
    let loopState: LoopResult | null = null;
    try {
      loopState = await recordAgentAction({
        runId: openCodeLoopRunId(request),
        action: scope.action,
        tool: scope.tool,
        details: { resources: request.resources || [], save: request.save || [] }
      });
    } catch {
      loopState = null;
    }

    try {
      const remembered = await matchRememberedPermission(scope, command || undefined);
      if (remembered.matched && !remembered.blockedByRisk && !loopState?.paused) {
        await replyPermission(request, "once", `opencode-remembered-${request.id}`);
        pendingPermission = null;
        pendingPermissionSafety = "";
        renderPermission();
        showToast(t("opencode.permission.rememberedApplied"));
        setExecutionState("running");
        return;
      }
    } catch {
      // Fall through to the explicit approval UI.
    }

    pendingPermission = request;
    pendingPermissionSafety = loopState?.paused ? loopMessage(loopState) : "";
    renderPermission();
    setExecutionState("waiting_for_approval");
  }

  function renderPermission() {
    permission.classList.toggle("hidden", !pendingPermission);
    if (!pendingPermission) return;

    permissionTitle.textContent =
      pendingPermission.action || t("opencode.permission.defaultTitle");

    const projectContext =
      activeSession ? sessionDirectory(activeSession) : directory || t("opencode.sidebar.directoryFallback");
    permissionDetail.textContent = [
      t("opencode.permission.metaBackend"),
      t("opencode.permission.metaSession", {
        id: pendingPermission.sessionID || activeSession?.id || t("common.unknown")
      }),
      t("opencode.permission.metaWorkspace", { path: projectContext }),
      t("opencode.permission.metaAction", {
        action: pendingPermission.action || t("opencode.permission.actionFallback")
      }),
      pendingPermission.resources?.length
        ? t("opencode.permission.resourcesHeading", {
            items: pendingPermission.resources.map(value => `- ${String(value)}`).join("\n")
          })
        : "",
      pendingPermission.save?.length
        ? t("opencode.permission.rulesHeading", {
            items: pendingPermission.save.map(value => `- ${String(value)}`).join("\n")
          })
        : "",
      pendingPermission.metadata
        ? t("opencode.permission.metadataHeading", {
            json: JSON.stringify(pendingPermission.metadata, null, 2)
          })
        : ""
    ].filter(Boolean).join("\n\n");
    if (pendingPermissionSafety) {
      permissionDetail.textContent += `\n\n${t("opencode.permission.safetyPauseHeading", { message: translateServerMessage(pendingPermissionSafety) })}`;
    }
  }

  async function answerPermission(reply: "once" | "always" | "reject") {
    if (!pendingPermission) return;

    const request = pendingPermission;
    const scope = openCodePermissionScope(request);
    const command = openCodePermissionCommand(request);
    let effectiveReply = reply;

    permissionReject.disabled = true;
    permissionOnce.disabled = true;
    permissionAlways.disabled = true;

    try {
      let commandRisk: CommandScan | null = null;
      if (reply !== "reject" && command) {
        commandRisk = await scanCommand(command);
        if (
          commandRisk.dangerous &&
          !window.confirm(
            t("opencode.permission.highRiskConfirm", {
              command: commandRisk.command,
              reasons: commandRisk.reasons.map(reason => `• ${translateServerMessage(reason)}`).join("\n")
            })
          )
        ) return;
        if (commandRisk.dangerous && reply === "always") {
          effectiveReply = "once";
          showToast(t("opencode.permission.highRiskOnceOnly"));
        }
      }

      if (reply !== "reject" && pendingPermissionSafety) {
        if (!window.confirm(t("opencode.permission.loopConfirm", { message: translateServerMessage(pendingPermissionSafety) }))) return;
        await continueAgentRun(openCodeLoopRunId(request)).catch(() => {});
      }

      if (effectiveReply === "always" && !commandRisk?.dangerous) {
        await rememberPermission(scope, {
          note: t("opencode.permission.rememberedNote"),
          ttlMs: 24 * 60 * 60 * 1000
        }).catch(() => {});
      }

      await replyPermission(request, effectiveReply, `opencode-permission-${request.id}-${effectiveReply}`);
      pendingPermission = null;
      pendingPermissionSafety = "";
      renderPermission();
      setExecutionState("running");
    } catch (error) {
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.permission.replyFailed"));
    } finally {
      permissionReject.disabled = false;
      permissionOnce.disabled = false;
      permissionAlways.disabled = false;
    }
  }

  function renderQuestion() {
    questionDock.classList.toggle("hidden", !pendingQuestion);
    questionOptions.replaceChildren();
    questionCustom.classList.add("hidden");
    questionCustom.value = "";
    questionAnswers = [];

    if (!pendingQuestion) return;

    const questions = pendingQuestion.questions ?? [];
    if (!questions.length) return;

    questionHeader.textContent =
      questions.length === 1
        ? questions[0].header || t("opencode.question.needsInput")
        : t("opencode.question.multipleHeader", { count: formatNumber(questions.length) });

    questionText.textContent =
      questions.length === 1
        ? questions[0].question
        : t("opencode.question.multipleSubtitle");

    questions.forEach((question, index) => {
      const selected = new Set<string>();
      questionAnswers.push(selected);

      const card = document.createElement("div");
      card.className = "ocx-question-card";

      if (questions.length > 1) {
        const head = document.createElement("div");
        head.className = "ocx-question-card-head";
        const label = document.createElement("strong");
        label.textContent = question.header || t("opencode.question.itemHeader", { index: formatNumber(index + 1) });
        const text = document.createElement("span");
        text.textContent = question.question;
        head.append(label, text);
        card.appendChild(head);
      }

      const optionsWrap = document.createElement("div");
      optionsWrap.className = "ocx-question-options-inner";

      for (const option of question.options ?? []) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "ocx-question-option";

        const label = document.createElement("strong");
        label.textContent = option.label;

        const description = document.createElement("span");
        description.textContent = option.description || "";

        button.append(label, description);
        button.addEventListener("click", () => {
          const multiple = Boolean(question.multiple);

          if (!multiple) {
            selected.clear();
            optionsWrap
              .querySelectorAll(".ocx-question-option")
              .forEach(item => item.classList.remove("selected"));
          }

          if (selected.has(option.label)) {
            selected.delete(option.label);
            button.classList.remove("selected");
          } else {
            selected.add(option.label);
            button.classList.add("selected");
          }
        });

        optionsWrap.appendChild(button);
      }

      if (question.custom !== false) {
        const customButton = document.createElement("button");
        customButton.type = "button";
        customButton.className = "ocx-question-option custom";
        const customLabel = document.createElement("strong");
        customLabel.textContent = t("opencode.question.otherLabel");
        const customDesc = document.createElement("span");
        customDesc.textContent = t("opencode.question.otherDesc");
        customButton.append(customLabel, customDesc);

        const customInput = document.createElement("input");
        customInput.type = "text";
        customInput.className = "ocx-question-custom hidden";
        customInput.placeholder = t("opencode.question.customPlaceholder");

        customButton.addEventListener("click", () => {
          customInput.classList.toggle("hidden");
          if (!customInput.classList.contains("hidden")) customInput.focus();
        });

        customInput.addEventListener("input", () => {
          const previous = [...selected].find(value => value.startsWith("__custom__:"));
          if (previous) selected.delete(previous);
          const value = customInput.value.trim();
          if (value) selected.add(`__custom__:${value}`);
        });

        optionsWrap.append(customButton, customInput);
      }

      card.appendChild(optionsWrap);
      questionOptions.appendChild(card);
    });
  }

  async function submitQuestion() {
    if (!pendingQuestion) return;

    const questions = pendingQuestion.questions ?? [];
    const answers = questionAnswers.map(set =>
      [...set].map(value =>
        value.startsWith("__custom__:") ? value.slice("__custom__:".length) : value
      )
    );

    if (
      answers.length !== questions.length ||
      answers.some(answer => answer.length === 0)
    ) {
      showToast(t("opencode.question.answerEvery"));
      return;
    }

    const request = pendingQuestion;
    questionSubmit.disabled = true;
    questionReject.disabled = true;

    try {
      await api(
        `/session/${encodeURIComponent(request.sessionID)}/question/${encodeURIComponent(request.id)}/reply`,
        {
          method: "POST",
          headers: { "x-pocket-operation-id": `opencode-question-${request.id}-reply-${crypto.randomUUID()}` },
          body: JSON.stringify({ answers })
        }
      );
      pendingQuestion = null;
      renderQuestion();
      setExecutionState("running");
    } catch (error) {
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.question.replyFailed"));
    } finally {
      questionSubmit.disabled = false;
      questionReject.disabled = false;
    }
  }

  async function rejectQuestion() {
    if (!pendingQuestion) return;

    const request = pendingQuestion;
    questionSubmit.disabled = true;
    questionReject.disabled = true;

    try {
      await api(
        `/session/${encodeURIComponent(request.sessionID)}/question/${encodeURIComponent(request.id)}/reject`,
        {
          method: "POST",
          headers: { "x-pocket-operation-id": `opencode-question-${request.id}-reject-${crypto.randomUUID()}` }
        }
      );
      pendingQuestion = null;
      renderQuestion();
      setExecutionState("running");
    } catch (error) {
      showToast(error instanceof Error ? translateServerMessage(error.message) : t("opencode.question.dismissFailed"));
    } finally {
      questionSubmit.disabled = false;
      questionReject.disabled = false;
    }
  }

  function scheduleRefresh(delay = 140) {
    if (refreshTimer !== null) window.clearTimeout(refreshTimer);

    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      if (!activeSession) return;

      void Promise.all([
        loadContext(),
        loadSessions(),
        syncPendingPermission(),
        syncPendingQuestion()
      ]);
    }, delay);
  }

  function stopLiveFallback() {
    if (liveFallbackTimer !== null) {
      window.clearTimeout(liveFallbackTimer);
      liveFallbackTimer = null;
    }
  }

  function startLiveFallback() {
    if (liveFallbackTimer !== null) return;

    const tick = async () => {
      liveFallbackTimer = null;
      if (!online || !activeSession || !isExecutionActive(executionState)) return;

      // OpenCode has had SSE regressions where the model keeps running but
      // message events do not reach remote clients. Reconcile from persisted
      // context only when the live stream has been quiet long enough.
      if (Date.now() - lastLiveEventAt > 650) {
        try {
          await loadContext();
          await recoverExecutionState();
        } catch {
          // Keep the live request running; the next tick can retry.
        }
      }

      if (online && activeSession && isExecutionActive(executionState)) {
        liveFallbackTimer = window.setTimeout(() => void tick(), 700);
      }
    };

    liveFallbackTimer = window.setTimeout(() => void tick(), 700);
  }

  function handleEvent(payload: Json) {
    const normalized = normalizeOpenCodeEvent(payload);
    const { type, props, sessionID } = normalized;

    if (type === "provider.updated" || type === "config.updated" || type === "auth.updated" || type.startsWith("provider.")) {
      void loadProviders(true).catch(() => {});
      return;
    }

    // With no conversation open, another session's events must not render here.
    if (sessionID && sessionID !== activeSession?.id) {
      if (type.startsWith("session.")) void loadSessions();
      return;
    }

    // Current OpenCode v1 SSE schema. Keep the older projected
    // session.* event handlers below for compatibility with newer/v2 builds.
    if (type === "message.part.updated") {
      const part = props?.part;
      if (!part) return;

      const key = streamKey({
        messageID: part.messageID,
        partID: part.id
      });

      if (part.type === "text") {
        livePartKinds.set(key, "text");
        const staleReasoning = liveReasoning.get(key);
        if (staleReasoning) {
          staleReasoning.closest("details")?.remove();
          liveReasoning.delete(key);
        }
        const body = ensureLiveText({
          messageID: part.messageID,
          partID: part.id
        });
        mergeAssistantText(body, {
          text: part.text,
          delta: props?.delta
        });
        followLatest();
        lastLiveEventAt = Date.now();
        setExecutionState("running");
        return;
      }

      if (part.type === "reasoning") {
        livePartKinds.set(key, "reasoning");
        const staleText = liveText.get(key);
        if (staleText) {
          staleText.closest(".ocx-message-row")?.remove();
          liveText.delete(key);
        }
        const body = ensureLiveReasoning({
          messageID: part.messageID,
          partID: part.id
        });
        body.textContent = mergeOpenCodeStreamText(body.textContent, {
          text: part.text,
          delta: props?.delta
        });
        followLatest();
        lastLiveEventAt = Date.now();
        setExecutionState("running");
        return;
      }

      if (part.type === "tool") {
        lastLiveEventAt = Date.now();
        scheduleRefresh(180);
        return;
      }
    }

    if (type === "message.part.delta") {
      // Non-text deltas update tool/metadata fields, not the chat transcript.
      // Reconcile the canonical context rather than creating a bogus text row.
      if (normalized.delta === null) {
        lastLiveEventAt = Date.now();
        scheduleRefresh(220);
        return;
      }
      const key = streamKey({
        messageID: props?.messageID,
        partID: props?.partID
      });
      const kind = livePartKinds.get(key);
      const data = {
        messageID: props?.messageID,
        partID: props?.partID
      };
      const body =
        kind === "reasoning"
          ? ensureLiveReasoning(data)
          : ensureLiveText(data);
      if (kind === "reasoning") {
        body.textContent = mergeOpenCodeStreamText(body.textContent, normalized);
      } else {
        mergeAssistantText(body, normalized);
      }
      followLatest();
      lastLiveEventAt = Date.now();
      setExecutionState("running");
      return;
    }

    if (type === "session.status") {
      lastLiveEventAt = Date.now();
      // OpenCode 1.x retries a failing upstream call (quota, credentials)
      // instead of failing the turn: say why the run is still working.
      if (normalized.retry && (!activeSession || normalized.sessionID === activeSession.id)) {
        const retryMessage = normalized.retry.message
          ? translateServerMessage(String(normalized.retry.message))
          : t("opencode.retry.upstreamFailed");
        showToast(
          normalized.retry.attempt
            ? t("opencode.retry.toastWithAttempt", {
                attempt: formatNumber(Number(normalized.retry.attempt)),
                message: retryMessage
              })
            : t("opencode.retry.toast", { message: retryMessage })
        );
      }
      if (normalized.executionState) {
        setExecutionState(normalized.executionState);
        if (normalized.executionState === "completed") scheduleRefresh(60);
      }
      return;
    }

    if (type === "session.idle" || type === "session.error") {
      lastLiveEventAt = Date.now();
      clearLiveStreams();
      trimTranscript();
      if (normalized.executionState) setExecutionState(normalized.executionState);
      scheduleRefresh(60);
      return;
    }

    if (type === "session.updated") {
      lastLiveEventAt = Date.now();
      void loadSessions();
      return;
    }

    if (type === "session.text.started") {
      ensureLiveText(props);
      setExecutionState("running");
      return;
    }

    if (type === "session.text.delta") {
      const body = ensureLiveText(props);
      mergeAssistantText(body, normalized);
      followLatest();
      setExecutionState("running");
      return;
    }

    if (type === "session.text.ended") {
      const key = streamKey(props);
      const body = ensureLiveText(props);
      mergeAssistantText(body, normalized);
      retireLiveStream(key);
      trimTranscript();
      followLatest();
      return;
    }

    if (type === "session.reasoning.started") {
      ensureLiveReasoning(props);
      setExecutionState("running");
      return;
    }

    if (type === "session.reasoning.delta") {
      const body = ensureLiveReasoning(props);
      body.textContent = mergeOpenCodeStreamText(body.textContent, normalized);
      followLatest();
      setExecutionState("running");
      return;
    }

    if (type === "session.reasoning.ended") {
      const key = streamKey(props);
      const body = ensureLiveReasoning(props);
      body.textContent = mergeOpenCodeStreamText(body.textContent, normalized);
      retireLiveStream(key);
      trimTranscript();
      return;
    }

    if (type === "session.execution.started") {
      setExecutionState("running");
      return;
    }

    if (type === "session.execution.succeeded") {
      setExecutionState("completed");
      scheduleRefresh(60);
      return;
    }

    if (type === "session.execution.failed") {
      setExecutionState("failed");
      scheduleRefresh(60);
      return;
    }

    if (type === "session.execution.interrupted") {
      setExecutionState("interrupted");
      scheduleRefresh(60);
      return;
    }

    if (type === "permission.asked") {
      if (!activeSession || props?.sessionID === activeSession.id) {
        void prepareOpenCodePermission(props as PendingPermission);
      }
      return;
    }

    if (type === "permission.replied") {
      if (pendingPermission?.id === props?.requestID) {
        pendingPermission = null;
        pendingPermissionSafety = "";
        renderPermission();
        if (executionState === "waiting_for_approval") {
          setExecutionState("running");
        }
      }
      return;
    }

    if (type === "question.asked") {
      if (props && (!activeSession || props.sessionID === activeSession.id)) {
        pendingQuestion = props as PendingQuestion;
        renderQuestion();
        setExecutionState("waiting_for_input");
      }
      return;
    }

    if (type === "question.resolved") {
      if (pendingQuestion?.id === props?.requestID) {
        pendingQuestion = null;
        renderQuestion();
        if (executionState === "waiting_for_input") {
          setExecutionState("running");
        }
      }
      return;
    }

    if (
      type === "session.agent.selected" &&
      activeSession &&
      sessionID === activeSession.id
    ) {
      const agent = props?.agent;
      if (typeof agent === "string") {
        selectedAgent = agent;
        activeSession.agent = agent;
        localStorage.setItem("opencode-pocket-opencode-agent", agent);
        updateContextUI();
      }
      return;
    }

    if (
      type === "session.model.selected" &&
      activeSession &&
      sessionID === activeSession.id
    ) {
      const model = props?.model;
      if (model?.providerID && (model?.modelID || model?.id)) {
        selectedModel = {
          providerID: String(model.providerID),
          modelID: String(model.modelID || model.id)
        };
        activeSession.model = model;
        localStorage.setItem("opencode-pocket-model", JSON.stringify(selectedModel));
        updateContextUI();
      }
      return;
    }

    if (
      type === "session.tool.called" ||
      type === "session.tool.success" ||
      type === "session.tool.failed" ||
      type === "session.shell.started" ||
      type === "session.shell.ended"
    ) {
      // Tool events are less latency-sensitive; reconcile after a short debounce.
      scheduleRefresh(220);
      return;
    }

    if (
      type === "session.renamed" ||
      type === "session.created" ||
      type === "session.deleted"
    ) {
      void loadSessions();
    }
  }

  function applyReplayState(event: Json) {
    if (event?.backend && event.backend !== "opencode") return;
    const type = String(event?.type || "");
    const state = String(event?.payload?.state || "");

    if (state === "running") setExecutionState("running");
    else if (state === "waiting_for_approval") setExecutionState("waiting_for_approval");
    else if (state === "waiting_for_input") setExecutionState("waiting_for_input");
    else if (state === "failed") setExecutionState("failed");
    else if (state === "completed") setExecutionState("completed");
    else if (state === "interrupted") setExecutionState("interrupted");
    else if (type === "approval") setExecutionState("waiting_for_approval");
    else if (type === "question") setExecutionState("waiting_for_input");
    else if (type === "failure") setExecutionState("failed");
    else if (type === "completion") setExecutionState("completed");
  }

  async function replayWorkspaceState(sessionId: string) {
    const storageKey = `devmoter-chat-cursor:opencode:${sessionId}`;
    let cursor = localStorage.getItem(storageKey) || "0";

    for (let page = 0; page < 4; page += 1) {
      const response = await fetchWithTimeout(
        (input, init) => fetch(input, init),
        "/api/workspace-control/events?sessionId=" +
          encodeURIComponent(sessionId) +
          "&after=" +
          encodeURIComponent(cursor) +
          "&limit=500",
        { cache: "no-store" },
        REMOTE_REQUEST_TIMEOUT_MS,
        () => new Error(t("opencode.reconnect.replayTimeout"))
      );
      if (!response.ok) throw new Error(t("opencode.reconnect.replayUnavailable"));
      const payload = await response.json().catch(() => ({}));
      if (payload?.gap) {
        cursor = String(payload?.latestCursor || payload?.cursor || cursor);
        localStorage.setItem(storageKey, cursor);
        throw new Error(t("opencode.reconnect.replayGap"));
      }
      const items = Array.isArray(payload?.events) ? payload.events : [];
      for (const item of items) applyReplayState(item);
      const nextCursor = String(payload?.cursor || cursor);
      if (nextCursor === cursor || items.length === 0) break;
      cursor = nextCursor;
      if (items.length < 500) break;
    }

    localStorage.setItem(storageKey, cursor);
  }

  async function resumeFromBackground() {
    if (!online || resumeSyncInFlight) return;
    resumeSyncInFlight = true;
    const sessionId =
      activeSession?.id || localStorage.getItem("opencode-pocket-opencode-session") || "";

    let replayFallback = false;
    try {
      if (sessionId) {
        setExecutionState("reconnecting");
        try {
          await replayWorkspaceState(sessionId);
        } catch {
          replayFallback = true;
        }
      }

      disconnectEvents();
      const sync = await reconnectAfterSync(() => refresh(), () => connectEvents());

      if (sync.error) {
        setExecutionState(online ? "idle" : "offline");
        showToast(t("opencode.reconnect.syncFailedToast"));
        return;
      }

      if (sessionId && activeSession?.id === sessionId) {
        showToast(replayFallback ? t("opencode.reconnect.resyncedFallback") : t("opencode.reconnect.resyncedBackground"));
      }
    } finally {
      resumeSyncInFlight = false;
    }
  }

  function scheduleEventReconnect() {
    if (!shouldScheduleReconnect(online, reconnectTimer !== null)) return;

    const delay = reconnectDelay(reconnectAttempts);
    reconnectAttempts += 1;
    setExecutionState("reconnecting");

    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connectEvents();
    }, delay);
  }

  function connectEvents() {
    if (!shouldOpenEventSource(online, Boolean(eventSource))) return;
    // A background tab holds no stream: HTTP/1.1 allows only six per host (#772).
    if (document.visibilityState === "hidden") return;

    eventSource = new EventSource("/api/opencode/event");
    let sleepingStream = false;
    let recoveryTimer: number | null = null;
    const clearRecoveryTimer = () => {
      if (recoveryTimer !== null) {
        window.clearTimeout(recoveryTimer);
        recoveryTimer = null;
      }
    };

    eventSource.addEventListener("sleeping", () => {
      sleepingStream = true;
      clearRecoveryTimer();
      lastLiveEventAt = Date.now();
      if (executionState === "reconnecting") {
        setExecutionState("idle");
      }
    });

    eventSource.onopen = () => {
      reconnectAttempts = 0;
      lastLiveEventAt = Date.now();
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }

      if (executionState === "reconnecting" && !sleepingStream) {
        clearRecoveryTimer();
        recoveryTimer = window.setTimeout(() => {
          recoveryTimer = null;
          if (sleepingStream || executionState !== "reconnecting") return;
          void recoverAfterEventOpen(async () => {
            if (!(await refresh())) throw new Error(t("opencode.reconnect.refreshFailed"));
          }, error => {
            if (executionState === "reconnecting") {
              setExecutionState("idle");
              showToast(error
                ? t("opencode.reconnect.syncAfterOpenFailed")
                : t("opencode.reconnect.recovered"));
            }
          });
        }, 120);
      }
    };

    eventSource.onmessage = event => {
      sleepingStream = false;
      try {
        lastLiveEventAt = Date.now();
        handleEvent(JSON.parse(event.data));
      } catch {
        // Ignore malformed event frames.
      }
    };

    eventSource.onerror = () => {
      clearRecoveryTimer();
      eventSource?.close();
      eventSource = null;
      scheduleEventReconnect();
    };
  }

  function disconnectEvents() {
    stopLiveFallback();
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempts = 0;
    eventSource?.close();
    eventSource = null;
  }

  function runtimeModelRows() {
    const view = providers.map(provider => ({
      id: provider.id,
      name: provider.name || provider.id,
      models: Object.fromEntries(normalizeModels(provider).map(model => [model.id, model]))
    }));
    return filterOpenCodePickerModels(view, {
      query: modelPickerQuery,
      free: modelPickerFree,
      available: modelPickerAvailable,
      needsKey: modelPickerNeedsKey,
      connected: [...connectedProviders]
    });
  }

  function flatModelRows(result: ReturnType<typeof filterOpenCodePickerModels>) {
    return flattenOpenCodePickerRows(result, {
      free: modelPickerFree,
      deprecatedOpen: modelPickerDeprecatedOpen,
      expandedKeyProviders: modelPickerExpandedKeyProviders
    });
  }

  function renderModelSlot(item: typeof modelPickerRows[number]) {
    if (item.kind === "group") {
      const heading = document.createElement("div");
      heading.className = "ocx-picker-provider";
      heading.textContent = `${localizedPickerGroupName(item.name)} ${formatNumber(item.count)}`;
      return heading;
    }
    if (item.kind === "provider") {
      const heading = document.createElement("div");
      heading.className = "ocx-picker-provider";
      const strong = document.createElement("strong");
      const small = document.createElement("small");
      strong.textContent = item.name;
      small.textContent = connectedProviders.has(item.id)
        ? t("opencode.models.providerAvailable")
        : t("opencode.models.providerUnavailable");
      heading.append(strong, small);
      return heading;
    }
    if (item.kind === "keyProvider") {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "ocx-deprecated-toggle ocx-key-provider-toggle";
      toggle.dataset.keyProvider = item.id;
      toggle.setAttribute("aria-expanded", String(item.expanded));
      toggle.textContent = `${item.expanded ? "▾" : "▸"} ${item.name} ${formatNumber(item.count)}`;
      toggle.addEventListener("click", () => {
        if (modelPickerExpandedKeyProviders.has(item.id)) modelPickerExpandedKeyProviders.delete(item.id);
        else modelPickerExpandedKeyProviders.add(item.id);
        modelPickerRows = flatModelRows(runtimeModelRows());
        modelPickerWindowKey = "";
        syncModelWindow(false);
      });
      return toggle;
    }
    const row = item.row;
    const model = row.model as OpenCodeModel;
    const selected = selectedModel?.providerID === row.providerID && selectedModel?.modelID === model.id;
    const option = document.createElement("button");
    option.type = "button";
    option.disabled = !row.selectable;
    option.className = "ocx-picker-row " + (selected ? "selected " : "") + (row.selectable ? "" : "unavailable");
    const copy = document.createElement("span");
    const title = document.createElement("strong");
    const detail = document.createElement("small");
    title.textContent = shortModelName(model.name, model.id);
    // Provider (or why the model can't be picked) is the one muted line; the full id and
    // pricing stay available on long-press / hover without crowding the row.
    detail.textContent = row.selectable
      ? (providers.find(provider => provider.id === row.providerID)?.name || row.providerID)
      : localizedModelReason(row);
    option.title = `${row.providerID}/${model.id} · ${localizedModelPricingDetail(model.cost)}`;
    copy.append(title, detail);
    option.append(copy);
    if (row.selectable) {
      option.addEventListener("click", () => {
        void switchModel({ providerID: row.providerID, modelID: model.id })
          .then(() => paintRuntimePicker(false))
          .catch(() => {});
      });
    }
    return option;
  }

  function syncModelWindow(resetScroll: boolean) {
    const scroller = modalBody.querySelector<HTMLElement>("#ocxModelScroll");
    const spacer = scroller?.querySelector<HTMLElement>(".ocx-model-spacer");
    const windowEl = scroller?.querySelector<HTMLElement>(".ocx-model-window");
    if (!scroller || !spacer || !windowEl) return;
    if (resetScroll) scroller.scrollTop = 0;
    const rows = modelPickerRows;
    spacer.style.height = `${rows.length * MODEL_ROW_PX}px`;
    if (!rows.length) {
      windowEl.replaceChildren();
      const empty = document.createElement("div");
      empty.className = "ocx-modal-empty";
      empty.textContent = t("opencode.models.noMatch");
      windowEl.appendChild(empty);
      modelPickerWindowKey = "empty";
      return;
    }
    const height = scroller.clientHeight;
    if (height <= 0) {
      if (scroller.dataset.measuring !== "1") {
        scroller.dataset.measuring = "1";
        requestAnimationFrame(() => {
          scroller.dataset.measuring = "";
          syncModelWindow(false);
        });
      }
      return;
    }
    const { start, end } = openCodePickerWindow(scroller.scrollTop, height, rows.length, MODEL_ROW_PX);
    const key = `${start}:${end}:${rows.length}:${modelPickerDeprecatedOpen}:${selectedModel?.providerID || ""}/${selectedModel?.modelID || ""}`;
    if (key === modelPickerWindowKey) return;
    modelPickerWindowKey = key;
    windowEl.style.transform = `translateY(${start * MODEL_ROW_PX}px)`;
    windowEl.replaceChildren();
    for (let index = start; index < end; index++) windowEl.appendChild(renderModelSlot(rows[index]));
  }

  function paintRuntimePicker(resetScroll = false) {
    const result = runtimeModelRows();
    modelPickerRows = flatModelRows(result);
    const filterSelect = modalBody.querySelector<HTMLSelectElement>("#ocxModelFilter");
    if (filterSelect) {
      const counts: Record<ModelPickerFilter, number> = {
        all: result.counts.shown,
        free: result.counts.free,
        available: result.counts.available,
        needsKey: result.counts.needsKey,
        deprecated: result.deprecated.length
      };
      for (const option of filterSelect.options) {
        const filter = option.value as ModelPickerFilter;
        option.textContent = `${MODEL_FILTER_LABELS[filter]} ${formatNumber(counts[filter])}`;
      }
      filterSelect.value = currentModelFilter();
    }
    modelPickerWindowKey = "";
    syncModelWindow(resetScroll);
  }

  function mountRuntimePicker() {
    modalBody.replaceChildren();
    const toolbar = document.createElement("div");
    toolbar.className = "ocx-model-toolbar";
    const search = document.createElement("input");
    search.id = "ocxModelSearch";
    search.type = "search";
    search.placeholder = t("opencode.models.searchPlaceholder");
    search.value = modelPickerQuery;
    search.setAttribute("aria-label", t("opencode.models.searchAria"));
    toolbar.appendChild(search);
    // One compact filter control replaces the four toggle chips (free / ready / needs key / deprecated).
    const filter = document.createElement("select");
    filter.id = "ocxModelFilter";
    filter.className = "ocx-model-filter";
    filter.setAttribute("aria-label", t("opencode.models.filterAria"));
    for (const value of MODEL_FILTERS) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = MODEL_FILTER_LABELS[value];
      filter.appendChild(option);
    }
    filter.value = currentModelFilter();
    filter.addEventListener("change", () => {
      applyModelFilter(filter.value as ModelPickerFilter);
      paintRuntimePicker(true);
    });
    toolbar.appendChild(filter);
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "ocx-model-refresh";
    refresh.textContent = "↻";
    refresh.title = t("common.refresh");
    refresh.setAttribute("aria-label", t("opencode.models.refreshAria"));
    refresh.addEventListener("click", () => {
      void loadProviders(true).catch(error => showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error))));
    });
    toolbar.appendChild(refresh);
    search.addEventListener("input", () => {
      modelPickerQuery = search.value;
      paintRuntimePicker(true);
    });
    modalBody.appendChild(toolbar);

    const modelSection = document.createElement("section");
    modelSection.className = "ocx-picker-section ocx-model-section";
    const scroller = document.createElement("div");
    scroller.id = "ocxModelScroll";
    scroller.className = "ocx-model-scroll";
    const spacer = document.createElement("div");
    spacer.className = "ocx-model-spacer";
    const windowEl = document.createElement("div");
    windowEl.className = "ocx-model-window";
    spacer.appendChild(windowEl);
    scroller.appendChild(spacer);
    let scheduled = false;
    scroller.addEventListener("scroll", () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        syncModelWindow(false);
      });
    }, { passive: true });
    modelSection.append(scroller);
    modalBody.appendChild(modelSection);
  }

  function showRuntimePicker() {
    closeSidebar();
    runtimePickerVisible = true;
    const existing = modalBody.querySelector("#ocxModelSearch");
    if (modal.classList.contains("hidden") || !existing) {
      if (modal.classList.contains("hidden")) {
        modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : menu;
      }
      closeComposerMenus();
      modal.classList.add("ocx-runtime-modal");
      modalTitle.textContent = t("opencode.models.modalTitle");
      modalSubtitle.textContent = "";
      modal.classList.remove("hidden");
      syncOverlayState();
      mountRuntimePicker();
      void loadProviders(true).catch(error =>
        showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error)))
      );
    } else {
      modal.classList.add("ocx-runtime-modal");
      syncOverlayState();
    }
    paintRuntimePicker(false);
    modalClose.focus({ preventScroll: true });
  }

  function persistImportedThreads() {
    localStorage.setItem(
      "opencode-pocket-imported-threads",
      JSON.stringify(importedThreads.slice(0, 20))
    );
  }

  function downloadText(name: string, content: string) {
    const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportActiveSession() {
    if (!activeSession) {
      showToast(t("opencode.tools.openSessionFirst"));
      return;
    }
    const context = await api<Json[]>(
      "/session/" + encodeURIComponent(activeSession.id) + "/context"
    );
    const list = Array.isArray(context) ? context : [];
    sessionMessageCounts.set(activeSession.id, countTranscriptMessages(list));
    const markdown = sessionContextToMarkdown(activeSession, list);
    const fileName = (activeSession.title || activeSession.id || "session")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "session";
    downloadText(fileName + ".md", markdown);
    renderSessions();
    showToast(t("opencode.tools.markdownExported"));
  }

  function showImportedThread(thread: ImportedThread) {
    openModal(
      thread.title || t("opencode.tools.importedThreadFallback"),
      t("opencode.tools.importedFrom", { origin: thread.origin })
    );
    modalBody.replaceChildren();

    const notice = document.createElement("div");
    notice.className = "ocx-import-notice";
    notice.textContent = t("opencode.tools.readOnlyArchiveNotice");
    modalBody.appendChild(notice);

    if (thread.unsupported.length) {
      const unsupported = document.createElement("div");
      unsupported.className = "ocx-import-warning";
      unsupported.textContent = t("opencode.tools.unsupportedEvents", {
        types: [...new Set(thread.unsupported)].join(", ")
      });
      modalBody.appendChild(unsupported);
    }

    const importedTranscript = document.createElement("div");
    importedTranscript.className = "ocx-import-transcript";
    for (const message of thread.messages) {
      const row = document.createElement("section");
      row.className = "ocx-import-message " + message.role;
      const role = document.createElement("strong");
      role.textContent = localizedRole(message.role);
      const body = document.createElement("pre");
      body.textContent = message.text || "";
      row.append(role, body);
      importedTranscript.appendChild(row);
    }
    modalBody.appendChild(importedTranscript);

    const back = document.createElement("button");
    back.type = "button";
    back.className = "ocx-modal-button";
    back.textContent = t("opencode.tools.backToTools");
    back.addEventListener("click", showSessionTools);
    modalBody.appendChild(back);
  }

  function showSessionTools() {
    closeSidebar();
    openModal(t("opencode.tools.modalTitle"), t("opencode.tools.modalSubtitle"));
    modalBody.replaceChildren();

    const actions = document.createElement("section");
    actions.className = "ocx-session-tools";

    const exportButton = document.createElement("button");
    exportButton.type = "button";
    exportButton.className = "ocx-modal-button primary";
    exportButton.textContent = t("opencode.tools.exportMarkdownButton");
    exportButton.disabled = !activeSession;
    exportButton.addEventListener("click", () => {
      exportButton.disabled = true;
      void exportActiveSession()
        .catch(error => showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error))))
        .finally(() => {
          exportButton.disabled = !activeSession;
        });
    });

    const importButton = document.createElement("button");
    importButton.type = "button";
    importButton.className = "ocx-modal-button";
    importButton.textContent = t("opencode.tools.importJsonButton");

    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/json,.json";
    input.hidden = true;
    importButton.addEventListener("click", () => input.click());
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (!file) return;
      if (file.size > 4 * 1024 * 1024) {
        showToast(t("opencode.tools.importTooLarge"));
        input.value = "";
        return;
      }
      void file.text().then(text => {
        const parsed = JSON.parse(text);
        const imported = normalizeExternalThread(parsed);
        importedThreads = [
          { ...imported, id: imported.id + "-" + Date.now().toString(36) },
          ...importedThreads
        ].slice(0, 20);
        persistImportedThreads();
        showSessionTools();
        showToast(
          imported.unsupported.length
            ? t("opencode.tools.importedWithUnsupported")
            : t("opencode.tools.importedArchive")
        );
      }).catch(error => {
        showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error)));
      }).finally(() => {
        input.value = "";
      });
    });

    const wake = document.createElement("label");
    wake.className = "ocx-wake-lock-setting";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = wakeLockEnabled();
    checkbox.disabled = !wakeLockSupported();
    const wakeCopy = document.createElement("span");
    const wakeTitle = document.createElement("strong");
    wakeTitle.textContent = t("opencode.tools.wakeTitle");
    const wakeMeta = document.createElement("small");
    wakeMeta.textContent = wakeLockSupported()
      ? t("opencode.tools.wakeSupportedDesc")
      : t("opencode.tools.wakeUnsupportedDesc");
    wakeCopy.append(wakeTitle, wakeMeta);
    wake.append(checkbox, wakeCopy);
    checkbox.addEventListener("change", () => {
      setWakeLockEnabled(checkbox.checked);
      setWakeLockExecutionActive("opencode", isExecutionActive(executionState));
      showToast(checkbox.checked ? t("opencode.tools.wakeEnabledToast") : t("opencode.tools.wakeDisabledToast"));
    });

    actions.append(exportButton, importButton, input, wake);
    modalBody.appendChild(actions);

    const importedTitle = document.createElement("div");
    importedTitle.className = "ocx-modal-section-title";
    importedTitle.textContent = t("opencode.tools.importedListTitle");
    modalBody.appendChild(importedTitle);

    const list = document.createElement("div");
    list.className = "ocx-import-list";
    if (!importedThreads.length) {
      const empty = document.createElement("div");
      empty.className = "ocx-empty";
      empty.textContent = t("opencode.tools.noImportedThreads");
      list.appendChild(empty);
    }

    for (const thread of importedThreads) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ocx-import-row";
      const copy = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = thread.title;
      const meta = document.createElement("small");
      meta.textContent = thread.unsupported.length
        ? t("opencode.tools.importedMetaUnsupported", {
            origin: thread.origin,
            count: formatNumber(thread.messages.length),
            unsupported: formatNumber(thread.unsupported.length)
          })
        : t("opencode.tools.importedMeta", {
            origin: thread.origin,
            count: formatNumber(thread.messages.length)
          });
      copy.append(title, meta);
      const chevron = document.createElement("span");
      chevron.textContent = "›";
      button.append(copy, chevron);
      button.addEventListener("click", () => showImportedThread(thread));
      list.appendChild(button);
    }
    modalBody.appendChild(list);
  }

  function showSessionDetails() {
    if (!activeSession) {
      void createSession();
      return;
    }

    openModal(sessionLabel(activeSession), activeSession.id);
    const detailGrid = document.createElement("div");
    detailGrid.className = "ocx-detail-grid";
    for (const [label, value] of [
      [t("opencode.details.agent"), activeSession.agent || selectedAgent],
      [t("opencode.details.model"), activeSession.model?.modelID || activeSession.model?.id || selectedModel?.modelID || t("common.default")],
      [t("opencode.details.directory"), sessionDirectory(activeSession) || t("opencode.sidebar.directoryFallback")],
      [t("opencode.details.inputTokens"), formatNumber(Number(activeSession.tokens?.input ?? 0))],
      [t("opencode.details.outputTokens"), formatNumber(Number(activeSession.tokens?.output ?? 0))],
      [t("opencode.details.cost"), Number(activeSession.cost || 0).toFixed(4)]
    ]) {
      const cell = document.createElement("div");
      const name = document.createElement("span");
      const detail = document.createElement("strong");
      name.textContent = String(label);
      detail.textContent = String(value);
      cell.append(name, detail);
      detailGrid.appendChild(cell);
    }

    const detailActions = document.createElement("div");
    detailActions.className = "ocx-detail-actions";

    const exportButton = document.createElement("button");
    exportButton.id = "ocxExportSession";
    exportButton.type = "button";
    exportButton.className = "ocx-modal-button primary";
    exportButton.textContent = t("opencode.tools.exportShortButton");
    exportButton.addEventListener("click", () => {
      void exportActiveSession().catch(error =>
        showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error)))
      );
    });

    const openToolsButton = document.createElement("button");
    openToolsButton.id = "ocxOpenSessionTools";
    openToolsButton.type = "button";
    openToolsButton.className = "ocx-modal-button";
    openToolsButton.textContent = t("opencode.tools.modalTitle");
    openToolsButton.addEventListener("click", showSessionTools);

    detailActions.append(exportButton, openToolsButton);
    modalBody.replaceChildren(detailGrid, detailActions);
  }

  async function refresh(): Promise<boolean> {
    const refreshGeneration = refreshRequests.begin();
    latestSessionListRequest = sessionListRequests.begin();
    const historyGenerationAtStart = latestSessionListRequest;
    let historyRequestGeneration: number | null = null;
    if (!online) {
      sessionListStatus = "offline";
      renderSessions();
      return false;
    }

    setSideStatus("syncing");
    if (!sessions.length) {
      sessionListStatus = "loading";
      renderSessions();
    }
    try {
      setActivity(t("opencode.activity.syncing"), "syncing");
      await Promise.all([
        loadLocation(),
        loadProviders(),
        loadAgents(),
        loadCommands(),
        loadSkills()
      ]);
      if (!refreshRequests.isCurrent(refreshGeneration)) return false;
      const sessionLoad = loadSessions();
      historyRequestGeneration = latestSessionListRequest;
      const sessionsLoaded = await sessionLoad;
      if (!refreshRequests.isCurrent(refreshGeneration)) return false;
      if (!sessionsLoaded) throw new Error(t("opencode.sessions.refreshHistoryFailed"));

      if (activeSession) {
        await Promise.all([
          loadContext(),
          syncPendingPermission(),
          syncPendingQuestion()
        ]);
        await recoverExecutionState();
      } else if (executionState === "reconnecting" || executionState === "offline") {
        setExecutionState("idle");
      }
      return true;
    } catch (error) {
      const historyRequestIsCurrent = historyRequestGeneration === null
        ? latestSessionListRequest === historyGenerationAtStart
        : historyRequestGeneration === latestSessionListRequest;
      if (!refreshRequests.isCurrent(refreshGeneration) || !historyRequestIsCurrent) return false;
      if (!sessions.length && sessionListStatus === "loading") {
        sessionListStatus = online ? "error" : "offline";
        renderSessions();
      }
      setActivity(t("opencode.activity.error"), "error");
      showToast(error instanceof Error ? translateServerMessage(error.message) : translateServerMessage(String(error)));
      return false;
    } finally {
      if (refreshRequests.isCurrent(refreshGeneration)) setSideStatus(online ? "idle" : "offline");
    }
  }

  // Quiet drawer status: a muted dot when idle, short text only while syncing or offline.
  function setSideStatus(state: "idle" | "syncing" | "offline") {
    sideStatus.dataset.state = state;
    const text = state === "syncing"
      ? t("opencode.sideStatus.syncing")
      : state === "offline"
        ? t("opencode.sideStatus.offline")
        : "";
    sideStatus.setAttribute("aria-label", text || t("common.ready"));
    sideStatus.querySelector("span")!.textContent = text;
  }

  function setOnline(value: boolean) {
    const changed = online !== value;
    online = value;
    setSideStatus(value ? "idle" : "offline");
    setControlsEnabled(value);

    if (value) {
      connectEvents();
      ensureProviderRefresh();
      if (changed || executionState === "offline") {
        setExecutionState("reconnecting");
        void refresh();
      }
    } else {
      refreshRequests.begin();
      latestSessionListRequest = sessionListRequests.begin();
      sessionListStatus = "offline";
      renderSessions();
      setExecutionState("offline");
      stopProviderRefresh();
      disconnectEvents();
    }
  }

  menu.addEventListener("click", () => {
    if (sidebar.classList.contains("open")) closeSidebar();
    else openSidebar();
  });
  window.addEventListener("resize", () => syncOverlayState());
  window.addEventListener("devmoter:close-chat-history", () => closeSidebar());
  const closeLocalOverlays = () => {
    closeSidebar();
    closeModal();
    closeComposerMenus();
  };
  window.addEventListener("devmoter:global-nav-opened", closeLocalOverlays);
  window.addEventListener("devmoter:surface-changed", closeLocalOverlays);
  window.addEventListener("devmoter:surface-changed", () => drafts.sync());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void resumeFromBackground();
    else disconnectEvents();
  });
  window.addEventListener("pageshow", () => void resumeFromBackground());
  window.addEventListener("online", () => void resumeFromBackground());
  sidebarClose.addEventListener("click", () => closeSidebar());
  scrim.addEventListener("click", () => closeSidebar());
  sessionSearch.addEventListener("input", renderSessions);
  sessionSort.addEventListener("change", () => {
    sessionSortMode = sessionSort.value as SessionSortMode;
    localStorage.setItem("opencode-pocket-session-sort", sessionSortMode);
    renderSessions();
  });

  newSessionSide.addEventListener("click", () => void createSession());
  newSessionTop.addEventListener("click", () => void createSession());
  refreshButton.addEventListener("click", () => void refresh());

  sessionTitleButton.addEventListener("click", showSessionDetails);
  modelButton.addEventListener("click", () => void showRuntimePicker());

  plus.addEventListener("click", () => {
    attachmentMenu.classList.toggle("hidden");
    plus.setAttribute("aria-expanded", String(!attachmentMenu.classList.contains("hidden")));
  });
  imageButton.addEventListener("click", () => imageInput.click());
  root.querySelector<HTMLButtonElement>("#ocxCopyLatest")!.addEventListener("click", () => {
    closeAttachmentMenu();
    // One answer can be rendered as several text parts: copy every part after the last user message.
    // While the newest turn has no answer yet, the previous answer stays the latest one.
    let previous = "";
    const parts: string[] = [];
    for (const row of Array.from(transcript.children)) {
      if (row.classList.contains("user")) {
        if (parts.length) previous = parts.join("\n\n");
        parts.length = 0;
      }
      const body = row.querySelector<HTMLElement>("[data-assistant-text]");
      const part = body ? assistantText.get(body) : "";
      if (part?.trim()) parts.push(part);
    }
    const text = latestAssistantText([previous, parts.join("\n\n")]);
    if (text) void copyAssistantCode(text);
    else showToast(t("chat.copyLatest.none"));
  });
  fileButton.addEventListener("click", () => fileInput.click());
  imageInput.addEventListener("change", () => {
    if (imageInput.files) void addAttachments(imageInput.files, true);
    imageInput.value = "";
    closeAttachmentMenu();
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files) void addAttachments(fileInput.files);
    fileInput.value = "";
    closeAttachmentMenu();
  });

  let composerDragDepth = 0;
  promptForm.addEventListener("dragenter", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    composerDragDepth += 1;
    promptForm.classList.add("dragging");
  });
  promptForm.addEventListener("dragover", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    promptForm.classList.add("dragging");
  });
  promptForm.addEventListener("dragleave", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    composerDragDepth = Math.max(0, composerDragDepth - 1);
    if (composerDragDepth === 0) promptForm.classList.remove("dragging");
  });
  promptForm.addEventListener("drop", event => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    composerDragDepth = 0;
    promptForm.classList.remove("dragging");
    closeAttachmentMenu();
    void addAttachments(event.dataTransfer.files);
  });
  voice.addEventListener("click", () => {
    const Recognition = (window as Window & { SpeechRecognition?: new () => any; webkitSpeechRecognition?: new () => any }).SpeechRecognition ||
      (window as Window & { webkitSpeechRecognition?: new () => any }).webkitSpeechRecognition;
    if (!Recognition) {
      showToast(t("opencode.voice.unsupported"));
      return;
    }
    const recognition = new Recognition();
    recognition.lang = speechRecognitionLanguage();
    recognition.interimResults = true;
    voice.classList.add("listening");
    recognition.onresult = (event: any) => {
      promptInput.value = Array.from(event.results as ArrayLike<{ 0: { transcript: string } }>)
        .map(result => result[0]?.transcript || "").join("");
      resizeComposer();
    };
    recognition.onerror = () => showToast(t("opencode.voice.failed"));
    recognition.onend = () => voice.classList.remove("listening");
    recognition.start();
  });

  slashButton.addEventListener("click", () => {
    if (!promptInput.value.startsWith("/")) {
      promptInput.value = "/";
      resizeComposer();
    }
    renderSlashPalette(promptInput.value);
    promptInput.focus();
  });

  promptInput.addEventListener("input", () => {
    resizeComposer();
    if (promptInput.value.startsWith("/")) {
      renderSlashPalette(promptInput.value);
      hideProjectContextPalette();
    } else {
      slashPalette.classList.add("hidden");
      void updateProjectContextSuggestions();
    }
  });

  promptInput.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;

    if (!slashPalette.classList.contains("hidden")) {
      const first = slashPalette.querySelector<HTMLButtonElement>(".ocx-command-row");
      if (first) {
        event.preventDefault();
        first.click();
      }
      return;
    }

    if (!contextPalette.classList.contains("hidden")) {
      const first = contextPalette.querySelector<HTMLButtonElement>(".ocx-command-row");
      if (first) {
        event.preventDefault();
        first.click();
      }
      return;
    }

    event.preventDefault();
    if (isExecutionActive(executionState)) return;
    void sendMessage();
  });

  promptForm.addEventListener("submit", event => {
    event.preventDefault();
    if (isExecutionActive(executionState)) {
      if (event.submitter === send) void interrupt();
      return;
    }
    void sendMessage();
  });

  permissionReject.addEventListener("click", () => void answerPermission("reject"));
  permissionOnce.addEventListener("click", () => void answerPermission("once"));
  permissionAlways.addEventListener("click", () => void answerPermission("always"));

  questionSubmit.addEventListener("click", () => void submitQuestion());
  questionReject.addEventListener("click", () => void rejectQuestion());

  modalClose.addEventListener("click", closeModal);
  modal.addEventListener("click", event => {
    if (event.target === modal) closeModal();
  });
  document.addEventListener("keydown", event => {
    if (!document.body.classList.contains("opencode-mode")) return;
    const historyOverlay = sidebar.classList.contains("open") && !dockedSidebar();
    const overlay = !modal.classList.contains("hidden") ? modal
      : historyOverlay ? sidebar : null;
    if (!overlay) {
      if (event.key === "Escape" && sidebar.classList.contains("open") && dockedSidebar()) {
        event.preventDefault();
        closeSidebar();
        return;
      }
      if (event.key === "Escape" && !attachmentMenu.classList.contains("hidden")) {
        event.preventDefault();
        closeAttachmentMenu();
        plus.focus({ preventScroll: true });
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (overlay === modal) closeModal();
      else closeSidebar();
      return;
    }
    if (event.key !== "Tab") return;
    const controls = Array.from(overlay.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]'
    )).filter(isVisibleFocusTarget);
    const first = controls[0];
    const last = controls.at(-1);
    if (!first || !last) return;
    const active = document.activeElement;
    if (!overlay.contains(active) || (event.shiftKey ? active === first : active === last)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus({ preventScroll: true });
    }
  });

  root.querySelectorAll<HTMLButtonElement>("[data-hint]").forEach(button => {
    button.addEventListener("click", () => {
      const hint = button.dataset.hint;
      if (hint === "plan") void setMode("plan");
      if (hint === "build") void setMode("build");
      if (hint === "command") {
        promptInput.value = "/";
        resizeComposer();
        renderSlashPalette("/");
        promptInput.focus();
      }
    });
  });

  updateContextUI();
  renderAttention();
  setWakeLockExecutionActive("opencode", false);
  resizeComposer();
  setOnline(false);

  return {
    setOnline,
    refresh
  };
}
