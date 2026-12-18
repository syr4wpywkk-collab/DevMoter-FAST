import "./antigravity.css";
import { SYSTEM_ICONS } from "./app-registry";
import { apiErrorMessage } from "./api-error.mjs";
import { renderChatMarkdown } from "./chat-markdown.mjs";
import { formatDateTime, formatNumber, t, translateServerMessage } from "./i18n";

type Project = { id: string; name: string; path: string; available?: boolean };
type Health = {
  installed: boolean;
  version?: string | null;
  auth?: { state?: string; detail?: string };
  message?: string | null;
  guidance?: string | null;
};
type Model = { id: string; label?: string };
type Conversation = { id: string; title?: string; updatedAt?: number; cwd?: string | null };
type PluginEntry = { name: string; version?: string; enabled?: boolean };
type PluginList = { raw?: string; entries?: PluginEntry[] | null };
type ChatMessage = { role: "user" | "assistant" | "error" | "note"; text: string; code?: string };
type LocalChat = {
  id: string;
  title: string;
  conversationId: string | null;
  projectId: string;
  updatedAt: number;
  messages: ChatMessage[];
};
type AntigravityEvent =
  | { type: "start"; runId: string }
  | { type: "session"; sessionId: string }
  | { type: "delta"; text: string }
  | { type: "tool"; name: string }
  | { type: "ping" }
  | { type: "done"; text: string; conversationId: string | null }
  | { type: "error"; error: string; code?: string };
type LiveRun = {
  chatId: string;
  runId: string;
  controller: AbortController;
  text: string;
  tool: string;
  startedAt: number;
  stopped: boolean;
};
type AntigravityOptions = {
  onIntegrations?: () => void;
};
export type AntigravityController = {
  refresh(): Promise<void>;
};

const CHATS_KEY = "devmoter-antigravity-chats";
const PROJECT_KEY = "opencode-pocket-project";
const MODEL_KEY = "devmoter-antigravity-model";
const MODE_KEY = "devmoter-antigravity-mode";
const EFFORT_KEY = "devmoter-antigravity-effort";
const DEVICE_TOKEN_KEY = "devmoter-device-token";
const CHAT_LIMIT = 30;
const MESSAGE_LIMIT = 100;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MENU_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
const MODE_VALUES = ["", "auto", "accept-edits", "plan"] as const;
const EFFORT_VALUES = ["", "low", "medium", "high", "xhigh", "max"] as const;

function escapeHtml(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function newId() {
  return globalThis.crypto?.randomUUID?.() ?? "00000000-0000-4000-8000-" + Date.now().toString(16).padStart(12, "0").slice(-12);
}

function titleFrom(text: string) {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  return chars.length > 40 ? `${chars.slice(0, 39).join("")}…` : clean || t("antigravity.newChat");
}

function requestHeaders() {
  const headers = new Headers({ "content-type": "application/json", "x-pocket-operation-id": newId() });
  const deviceToken = localStorage.getItem(DEVICE_TOKEN_KEY);
  if (deviceToken) headers.set("x-devmoter-device-token", deviceToken);
  return headers;
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = String(init.method || "GET").toUpperCase();
  const res = await fetch(path, {
    ...init,
    headers: {
      ...Object.fromEntries(requestHeaders().entries()),
      ...(init.headers || {})
    },
    cache: method === "GET" ? "no-store" : undefined
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(apiErrorMessage(payload, res.status));
  return payload as T;
}

function createNdjsonReader() {
  let buffer = "";
  const parse = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return null;
    try {
      return JSON.parse(trimmed) as AntigravityEvent;
    } catch {
      return null;
    }
  };
  return {
    push(chunk: string) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      return lines.map(parse).filter((event): event is AntigravityEvent => Boolean(event));
    },
    flush() {
      const last = parse(buffer);
      buffer = "";
      return last ? [last] : [];
    }
  };
}

function cleanStoredChat(value: unknown): LocalChat | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Partial<LocalChat>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  const messages = Array.isArray(raw.messages)
    ? raw.messages.filter((message): message is ChatMessage =>
        Boolean(message) &&
        typeof message === "object" &&
        ["user", "assistant", "error", "note"].includes(String((message as ChatMessage).role)) &&
        typeof (message as ChatMessage).text === "string"
      ).slice(-MESSAGE_LIMIT)
    : [];
  return {
    id: raw.id.slice(0, 80),
    title: typeof raw.title === "string" && raw.title ? raw.title.slice(0, 80) : t("antigravity.newChat"),
    conversationId: typeof raw.conversationId === "string" && raw.conversationId ? raw.conversationId.slice(0, 160) : null,
    projectId: typeof raw.projectId === "string" ? raw.projectId.slice(0, 200) : "",
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : 0,
    messages
  };
}

function loadChats(): LocalChat[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(CHATS_KEY) || "null");
    if (!Array.isArray(parsed?.chats)) return [];
    return parsed.chats.map(cleanStoredChat).filter((chat: unknown): chat is LocalChat => Boolean(chat))
      .sort((a: LocalChat, b: LocalChat) => b.updatedAt - a.updatedAt)
      .slice(0, CHAT_LIMIT);
  } catch {
    return [];
  }
}

function saveChats(chats: LocalChat[]) {
  try {
    const kept = chats
      .filter(chat => chat.messages.length || chat.conversationId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, CHAT_LIMIT)
      .map(chat => ({ ...chat, messages: chat.messages.slice(-MESSAGE_LIMIT) }));
    localStorage.setItem(CHATS_KEY, JSON.stringify({ version: 1, chats: kept }));
  } catch {
    // Private-mode storage failures must not interrupt the active run.
  }
}

function storedChoice(key: string, allowed: readonly string[]) {
  const value = localStorage.getItem(key) || "";
  return allowed.includes(value) ? value : "";
}

export function mountAntigravityChat(root: HTMLElement, options: AntigravityOptions = {}): AntigravityController {
  root.innerHTML = `
    <div class="agy-app">
      <header class="agy-topbar">
        <button type="button" class="agy-icon-button" data-agy-menu data-agy-history aria-haspopup="dialog" aria-expanded="false" aria-controls="agyHistoryRail" aria-label="${escapeHtml(t("antigravity.menuAria"))}">${MENU_ICON}</button>
        <div class="agy-brand">
          <strong>Antigravity</strong>
        </div>
        <span class="agy-health" data-agy-health role="status"></span>
      </header>

      <main class="agy-main">
        <section class="agy-setup" data-agy-setup hidden>
          <h2 data-agy-setup-title></h2>
          <p data-agy-setup-body></p>
          <button type="button" data-agy-open-integrations>${escapeHtml(t("antigravity.openIntegrations"))}</button>
        </section>
        <div class="agy-transcript" data-agy-transcript data-i18n-skip>
          <section class="agy-welcome" data-agy-welcome>
            <div class="agy-empty-state">
              <span class="agy-health" data-agy-empty-health></span>
              <h1>Antigravity</h1>
              <p>${escapeHtml(t("antigravity.welcomeBody"))}</p>
              <div class="agy-examples" data-agy-examples aria-label="${escapeHtml(t("antigravity.examplesAria"))}">
                <button type="button" data-agy-example>${escapeHtml(t("antigravity.example1"))}</button>
                <button type="button" data-agy-example>${escapeHtml(t("antigravity.example2"))}</button>
                <button type="button" data-agy-example>${escapeHtml(t("antigravity.example3"))}</button>
              </div>
            </div>
          </section>
          <div class="agy-messages" data-agy-messages aria-live="polite"></div>
        </div>
      </main>

      <section class="agy-composer-wrap">
        <form class="agy-composer" data-agy-form>
          <textarea data-agy-input rows="1" enterkeyhint="send" placeholder="${escapeHtml(t("antigravity.inputPlaceholder"))}" aria-label="${escapeHtml(t("antigravity.inputAria"))}"></textarea>
          <div class="agy-composer-foot">
            <button type="button" class="agy-composer-icon" data-agy-plus aria-haspopup="menu" aria-expanded="false" aria-controls="agyPlusMenu" aria-label="${escapeHtml(t("antigravity.plusAria"))}">${SYSTEM_ICONS.plus}</button>
            <button type="button" class="agy-model-chip" data-agy-model-chip aria-haspopup="dialog" aria-expanded="false" aria-controls="agyModelPicker">
              <span data-agy-chip-label></span>${SYSTEM_ICONS["chevron-down"]}
            </button>
            <small class="agy-run-status" data-agy-status role="status" aria-live="polite"></small>
            <button type="button" class="agy-cancel" data-agy-cancel hidden>${escapeHtml(t("antigravity.cancel"))}</button>
            <button type="submit" class="agy-send" data-agy-send aria-label="${escapeHtml(t("antigravity.sendAria"))}">${SYSTEM_ICONS.send}</button>
          </div>
        </form>
        <div class="agy-plus-menu" id="agyPlusMenu" data-agy-plus-menu role="menu" hidden>
          <button type="button" role="menuitem" data-agy-plugins-open>${SYSTEM_ICONS.extensions}<span>${escapeHtml(t("antigravity.plugins"))}</span></button>
        </div>
        <section class="agy-model-picker" id="agyModelPicker" data-agy-model-picker role="dialog" aria-modal="false" aria-label="${escapeHtml(t("antigravity.modelPickerAria"))}" hidden>
          <div class="agy-picker-section"><h2>${escapeHtml(t("antigravity.modelLabel"))}</h2><div data-agy-model-options></div></div>
          <div class="agy-picker-section"><h2>${escapeHtml(t("antigravity.modeLabel"))}</h2><div data-agy-mode-options></div></div>
          <div class="agy-picker-section"><h2>${escapeHtml(t("antigravity.effortLabel"))}</h2><div data-agy-effort-options></div></div>
        </section>
      </section>

      <div class="agy-scrim" data-agy-scrim hidden></div>
      <aside class="agy-rail" id="agyHistoryRail" data-agy-sheet role="dialog" aria-modal="true" aria-labelledby="agyRailTitle" hidden>
        <div class="agy-rail-head">
          <strong id="agyRailTitle">Antigravity</strong>
          <button type="button" class="agy-icon-button" data-agy-close-history aria-label="${escapeHtml(t("antigravity.closeHistory"))}">×</button>
        </div>
        <button type="button" class="agy-new-chat" data-agy-new>${escapeHtml(t("antigravity.newChat"))}</button>
        <div class="agy-rail-scroll">
          <section class="agy-rail-section" aria-labelledby="agyWorkspaceTitle">
            <h2 id="agyWorkspaceTitle">${escapeHtml(t("antigravity.workspaceLabel"))}</h2>
            <div class="agy-project-list" data-agy-project-list></div>
          </section>
          <section class="agy-rail-section" aria-labelledby="agyHistoryTitle">
            <h2 id="agyHistoryTitle">${escapeHtml(t("antigravity.historyTitle"))}</h2>
            <div class="agy-history" data-agy-history-list></div>
          </section>
        </div>
        <div class="agy-rail-footer">
          <button type="button" class="agy-app-menu" data-agy-app-menu>${escapeHtml(t("antigravity.appMenu"))}</button>
        </div>
      </aside>

      <div class="agy-plugin-layer" data-agy-plugin-layer hidden>
        <button type="button" class="agy-plugin-backdrop" data-agy-close-plugins aria-label="${escapeHtml(t("antigravity.closePlugins"))}"></button>
        <section class="agy-plugin-panel" role="dialog" aria-modal="true" aria-labelledby="agyPluginTitle" tabindex="-1">
          <div class="agy-plugin-head">
            <h2 id="agyPluginTitle">${escapeHtml(t("antigravity.pluginsTitle"))}</h2>
            <button type="button" class="agy-icon-button" data-agy-close-plugins aria-label="${escapeHtml(t("antigravity.closePlugins"))}">×</button>
          </div>
          <div class="agy-plugin-content" data-agy-plugin-content></div>
        </section>
      </div>
    </div>`;

  const transcript = root.querySelector<HTMLElement>("[data-agy-transcript]")!;
  const welcome = root.querySelector<HTMLElement>("[data-agy-welcome]")!;
  const messages = root.querySelector<HTMLElement>("[data-agy-messages]")!;
  const setup = root.querySelector<HTMLElement>("[data-agy-setup]")!;
  const setupTitle = root.querySelector<HTMLElement>("[data-agy-setup-title]")!;
  const setupBody = root.querySelector<HTMLElement>("[data-agy-setup-body]")!;
  const form = root.querySelector<HTMLFormElement>("[data-agy-form]")!;
  const input = root.querySelector<HTMLTextAreaElement>("[data-agy-input]")!;
  const send = root.querySelector<HTMLButtonElement>("[data-agy-send]")!;
  const cancel = root.querySelector<HTMLButtonElement>("[data-agy-cancel]")!;
  const status = root.querySelector<HTMLElement>("[data-agy-status]")!;
  const healthLabel = root.querySelector<HTMLElement>("[data-agy-health]")!;
  const emptyHealthLabel = root.querySelector<HTMLElement>("[data-agy-empty-health]")!;
  const projectList = root.querySelector<HTMLElement>("[data-agy-project-list]")!;
  const menuButton = root.querySelector<HTMLButtonElement>("[data-agy-menu]")!;
  const historyList = root.querySelector<HTMLElement>("[data-agy-history-list]")!;
  const rail = root.querySelector<HTMLElement>("[data-agy-sheet]")!;
  const scrim = root.querySelector<HTMLElement>("[data-agy-scrim]")!;
  const plusButton = root.querySelector<HTMLButtonElement>("[data-agy-plus]")!;
  const plusMenu = root.querySelector<HTMLElement>("[data-agy-plus-menu]")!;
  const chipButton = root.querySelector<HTMLButtonElement>("[data-agy-model-chip]")!;
  const chipLabel = root.querySelector<HTMLElement>("[data-agy-chip-label]")!;
  const modelPicker = root.querySelector<HTMLElement>("[data-agy-model-picker]")!;
  const modelOptions = root.querySelector<HTMLElement>("[data-agy-model-options]")!;
  const modeOptions = root.querySelector<HTMLElement>("[data-agy-mode-options]")!;
  const effortOptions = root.querySelector<HTMLElement>("[data-agy-effort-options]")!;
  const pluginLayer = root.querySelector<HTMLElement>("[data-agy-plugin-layer]")!;
  const pluginContent = root.querySelector<HTMLElement>("[data-agy-plugin-content]")!;

  let projects: Project[] = [];
  let models: Model[] = [];
  let conversations: Conversation[] = [];
  let health: Health | null = null;
  let chats = loadChats();
  let activeId: string | null = null;
  let live: LiveRun | null = null;
  let notice = "";
  let paintQueued = false;
  let pluginRequest = 0;
  let selectedModel = localStorage.getItem(MODEL_KEY) || "";
  let selectedMode = storedChoice(MODE_KEY, MODE_VALUES);
  let selectedEffort = storedChoice(EFFORT_KEY, EFFORT_VALUES);
  window.setInterval(() => renderStatus(), 1000);

  function activeChat() {
    return chats.find(chat => chat.id === activeId) || null;
  }

  function selectedProject() {
    const stored = localStorage.getItem(PROJECT_KEY) || "";
    return projects.find(project => project.id === stored) || projects[0] || null;
  }

  function usable() {
    return Boolean(health?.installed && health.auth?.state !== "unauthenticated" && selectedProject());
  }

  function copyText(text: string) {
    void navigator.clipboard?.writeText(text).catch(() => {});
  }

  function messageRow(message: ChatMessage, streaming = false) {
    const row = document.createElement("article");
    row.className = `agy-message ${message.role}${streaming ? " streaming" : ""}`;
    const body = document.createElement("div");
    body.className = "agy-message-body";
    if (message.role === "assistant") renderChatMarkdown(body, message.text, copyText);
    else body.textContent = message.text;
    row.append(body);
    return row;
  }

  const nearBottom = () => transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;

  function renderMessages(stick = true) {
    const chat = activeChat();
    const rows = chat?.messages ?? [];
    const running = Boolean(live && live.chatId === chat?.id);
    welcome.hidden = rows.length > 0 || running;
    messages.replaceChildren(...rows.map(message => messageRow(message)));
    if (live && live.chatId === chat?.id) {
      if (live.text) {
        messages.append(messageRow({ role: "assistant", text: live.text }, true));
      } else {
        const row = document.createElement("article");
        row.className = "agy-message assistant streaming";
        const waiting = document.createElement("div");
        waiting.className = "agy-thinking";
        waiting.textContent = t("antigravity.thinking");
        row.append(waiting);
        messages.append(row);
      }
    }
    if (stick) transcript.scrollTop = transcript.scrollHeight;
  }

  function healthText() {
    if (!health) return t("antigravity.status.loading");
    if (!health.installed) return t("antigravity.status.notInstalled");
    const state = health.auth?.state || "unknown";
    return `${health.version || "agy"} · ${t(`antigravity.status.auth.${state}`)}`;
  }

  function paintHealthPill(element: HTMLElement) {
    element.classList.remove("ready", "warning", "missing");
    element.textContent = healthText();
    if (!health) element.classList.add("warning");
    else if (!health.installed) element.classList.add("missing");
    else element.classList.add(health.auth?.state === "authenticated" ? "ready" : "warning");
  }

  function renderHealth() {
    paintHealthPill(healthLabel);
    paintHealthPill(emptyHealthLabel);
    const showSetup = Boolean(health && (!health.installed || health.auth?.state !== "authenticated"));
    setup.hidden = !showSetup;
    if (showSetup && health) {
      if (!health.installed) {
        setupTitle.textContent = t("antigravity.setup.installTitle");
        setupBody.textContent = health.guidance || health.message || t("antigravity.setup.installBody");
      } else if (health.auth?.state === "unauthenticated") {
        setupTitle.textContent = t("antigravity.setup.authTitle");
        setupBody.textContent = health.guidance || health.message || t("antigravity.setup.authBody");
      } else {
        setupTitle.textContent = t("antigravity.setup.unknownTitle");
        setupBody.textContent = health.guidance || health.message || t("antigravity.setup.unknownBody");
      }
    }
  }

  function renderProjects() {
    const project = selectedProject();
    projectList.replaceChildren();
    if (!projects.length) {
      const empty = document.createElement("p");
      empty.className = "agy-rail-empty";
      empty.textContent = t("antigravity.noProject");
      projectList.append(empty);
      return;
    }
    for (const item of projects) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "agy-project-open";
      if (item.id === project?.id) open.setAttribute("aria-current", "true");
      const name = document.createElement("strong");
      name.textContent = item.name;
      const path = document.createElement("small");
      path.textContent = item.path;
      open.append(name, path);
      open.addEventListener("click", () => {
        localStorage.setItem(PROJECT_KEY, item.id);
        closeHistory();
        render();
        input.focus({ preventScroll: true });
      });
      projectList.append(open);
    }
  }

  function renderStatus() {
    const runningHere = Boolean(live && live.chatId === activeId);
    if (live) {
      const seconds = Math.max(0, Math.floor((Date.now() - live.startedAt) / 1000));
      const what = !runningHere
        ? t("antigravity.otherChatReplying")
        : live.tool
          ? t("antigravity.runningTool", { tool: live.tool })
          : t("antigravity.replying");
      status.textContent = t("antigravity.statusWithSeconds", { what, seconds: formatNumber(seconds) });
    } else {
      status.textContent = notice;
    }
    const canSend = usable() && !live && Boolean(input.value.trim());
    send.disabled = !canSend;
    cancel.hidden = !runningHere;
    input.disabled = !usable() || Boolean(live);
    plusButton.disabled = !health?.installed;
    form.setAttribute("aria-busy", String(Boolean(runningHere)));
  }

  function renderHistory() {
    historyList.replaceChildren();
    const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);
    if (!sorted.length && !conversations.length) {
      const empty = document.createElement("p");
      empty.className = "agy-rail-empty";
      empty.textContent = t("antigravity.emptyHistory");
      historyList.append(empty);
      return;
    }
    if (sorted.length) {
      const label = document.createElement("h3");
      label.textContent = t("antigravity.localHistory");
      historyList.append(label);
    }
    for (const chat of sorted) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "agy-history-open";
      if (chat.id === activeId) open.setAttribute("aria-current", "true");
      const title = document.createElement("strong");
      title.textContent = chat.title;
      const meta = document.createElement("small");
      const project = projects.find(item => item.id === chat.projectId);
      meta.textContent = `${project?.name ? `${project.name} · ` : ""}${formatDateTime(chat.updatedAt)}`;
      open.append(title, meta);
      open.addEventListener("click", () => selectChat(chat.id));
      historyList.append(open);
    }
    const remote = conversations.filter(item => !chats.some(chat => chat.conversationId === item.id));
    if (remote.length) {
      const label = document.createElement("h3");
      label.textContent = t("antigravity.cliHistory");
      historyList.append(label);
    }
    for (const item of remote) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "agy-history-open";
      const title = document.createElement("strong");
      title.textContent = item.title || t("antigravity.remoteConversation");
      const meta = document.createElement("small");
      meta.textContent = item.updatedAt ? formatDateTime(item.updatedAt) : item.id;
      open.append(title, meta);
      open.addEventListener("click", () => resumeRemoteConversation(item));
      historyList.append(open);
    }
  }

  function modelDisplayName() {
    if (!selectedModel) return t("antigravity.modelDefault");
    const model = models.find(item => item.id === selectedModel);
    return model?.label && model.label !== model.id ? model.label : selectedModel;
  }

  function effortDisplayName() {
    return selectedEffort || t("antigravity.defaultEffort");
  }

  function pickerOption(container: HTMLElement, {
    value,
    label,
    current,
    select
  }: { value: string; label: string; current: string; select(value: string): void }) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "agy-picker-option";
    button.dataset.value = value;
    if (value === current) button.setAttribute("aria-current", "true");
    const text = document.createElement("span");
    text.textContent = label;
    button.append(text);
    if (value === current) {
      const check = document.createElement("span");
      check.className = "agy-picker-check";
      check.innerHTML = SYSTEM_ICONS.check;
      button.append(check);
    }
    button.addEventListener("click", () => {
      select(value);
      closeComposerPopovers();
      renderModelPicker();
      renderStatus();
    });
    container.append(button);
  }

  function renderModelPicker() {
    chipLabel.textContent = `${modelDisplayName()} · ${effortDisplayName()}`;
    modelOptions.replaceChildren();
    pickerOption(modelOptions, {
      value: "",
      label: t("antigravity.modelDefault"),
      current: selectedModel,
      select(value) {
        selectedModel = value;
        localStorage.setItem(MODEL_KEY, value);
      }
    });
    for (const model of models) {
      pickerOption(modelOptions, {
        value: model.id,
        label: model.label && model.label !== model.id ? `${model.label} (${model.id})` : model.id,
        current: selectedModel,
        select(value) {
          selectedModel = value;
          localStorage.setItem(MODEL_KEY, value);
        }
      });
    }

    modeOptions.replaceChildren();
    for (const value of MODE_VALUES) {
      pickerOption(modeOptions, {
        value,
        label: value ? t(`antigravity.mode.${value === "accept-edits" ? "acceptEdits" : value}`) : t("antigravity.defaultOption"),
        current: selectedMode,
        select(next) {
          selectedMode = next;
          localStorage.setItem(MODE_KEY, next);
        }
      });
    }

    effortOptions.replaceChildren();
    for (const value of EFFORT_VALUES) {
      pickerOption(effortOptions, {
        value,
        label: value || t("antigravity.defaultOption"),
        current: selectedEffort,
        select(next) {
          selectedEffort = next;
          localStorage.setItem(EFFORT_KEY, next);
        }
      });
    }
  }

  function render() {
    renderHealth();
    renderProjects();
    renderMessages();
    renderStatus();
    renderModelPicker();
    if (!rail.hidden) renderHistory();
  }

  function schedulePaint() {
    if (paintQueued) return;
    paintQueued = true;
    window.setTimeout(() => {
      paintQueued = false;
      if (!live || live.chatId !== activeId) return;
      renderMessages(nearBottom());
      renderStatus();
    }, 80);
  }

  function setOverlay(open: boolean) {
    rail.hidden = !open;
    scrim.hidden = !open;
    menuButton.setAttribute("aria-expanded", String(open));
  }

  function openHistory() {
    window.dispatchEvent(new CustomEvent("devmoter:close-global-nav"));
    renderProjects();
    renderHistory();
    setOverlay(true);
    root.querySelector<HTMLButtonElement>("[data-agy-close-history]")?.focus({ preventScroll: true });
  }

  function closeHistory() {
    if (rail.hidden) return;
    setOverlay(false);
    menuButton.focus({ preventScroll: true });
  }

  function closeComposerPopovers() {
    plusMenu.hidden = true;
    modelPicker.hidden = true;
    plusButton.setAttribute("aria-expanded", "false");
    chipButton.setAttribute("aria-expanded", "false");
  }

  function selectChat(id: string) {
    activeId = id;
    const projectId = activeChat()?.projectId;
    if (projectId && projects.some(project => project.id === projectId)) {
      localStorage.setItem(PROJECT_KEY, projectId);
    }
    closeHistory();
    render();
    input.focus({ preventScroll: true });
  }

  function startNewChat() {
    activeId = null;
    closeHistory();
    render();
    input.focus({ preventScroll: true });
  }

  function resumeRemoteConversation(item: Conversation) {
    const chat: LocalChat = {
      id: newId(),
      title: item.title || t("antigravity.remoteConversation"),
      conversationId: item.id,
      projectId: selectedProject()?.id || "",
      updatedAt: Date.now(),
      messages: [{ role: "note", text: t("antigravity.resumeNote") }]
    };
    chats = [chat, ...chats].slice(0, CHAT_LIMIT);
    activeId = chat.id;
    saveChats(chats);
    closeHistory();
    render();
  }

  function ensureChat(project: Project, prompt: string) {
    const existing = activeChat();
    if (existing) return existing;
    const chat: LocalChat = {
      id: newId(),
      title: titleFrom(prompt),
      conversationId: null,
      projectId: project.id,
      updatedAt: Date.now(),
      messages: []
    };
    chats = [chat, ...chats].slice(0, CHAT_LIMIT);
    activeId = chat.id;
    return chat;
  }

  function persist() {
    saveChats(chats);
  }

  function finishRun(run: LiveRun, finalMessages: ChatMessage[]) {
    if (live !== run) return;
    live = null;
    const chat = chats.find(item => item.id === run.chatId);
    if (chat) {
      chat.messages.push(...finalMessages);
      chat.updatedAt = Date.now();
      persist();
    }
    render();
    void refreshConversations();
  }

  function stopRun() {
    const run = live;
    if (!run || run.stopped) return;
    run.stopped = true;
    run.controller.abort();
    void fetch("/api/antigravity/chat/cancel", {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ runId: run.runId })
    }).catch(() => {});
    const partial: ChatMessage[] = run.text ? [{ role: "assistant", text: run.text }] : [];
    finishRun(run, [...partial, { role: "error", text: t("antigravity.stoppedMessage"), code: "cancelled" }]);
  }

  async function submit() {
    const prompt = input.value.trim();
    const project = selectedProject();
    if (!prompt || live || !project) return;
    const chat = ensureChat(project, prompt);
    chat.projectId = project.id;
    chat.messages.push({ role: "user", text: prompt });
    chat.updatedAt = Date.now();
    input.value = "";
    resizeInput();
    persist();

    const run: LiveRun = {
      chatId: chat.id,
      runId: newId(),
      controller: new AbortController(),
      text: "",
      tool: "",
      startedAt: Date.now(),
      stopped: false
    };
    if (!RUN_ID.test(run.runId)) {
      throw new Error("This browser could not create a valid run id");
    }
    live = run;
    notice = "";
    render();

    let done: Extract<AntigravityEvent, { type: "done" }> | null = null;
    let streamError: Extract<AntigravityEvent, { type: "error" }> | null = null;
    try {
      const response = await fetch("/api/antigravity/chat", {
        method: "POST",
        headers: requestHeaders(),
        body: JSON.stringify({
          projectId: project.id,
          prompt,
          runId: run.runId,
          conversationId: chat.conversationId,
          model: selectedModel || null,
          mode: selectedMode || null,
          effort: selectedEffort || null
        }),
        signal: run.controller.signal
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        throw new Error(apiErrorMessage(payload, response.status));
      }
      if (!response.body) throw new Error(t("antigravity.connectionClosed"));
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const ndjson = createNdjsonReader();
      for (;;) {
        const { value, done: complete } = await reader.read();
        if (complete) break;
        for (const event of ndjson.push(decoder.decode(value, { stream: true }))) {
          if (event.type === "session" && !chat.conversationId) {
            chat.conversationId = event.sessionId;
            persist();
          } else if (event.type === "delta") {
            run.text += event.text;
            schedulePaint();
          } else if (event.type === "tool") {
            run.tool = event.name;
            schedulePaint();
          } else if (event.type === "done") {
            done = event;
            if (event.conversationId) chat.conversationId = event.conversationId;
          } else if (event.type === "error") {
            streamError = event;
          }
        }
      }
      for (const event of ndjson.flush()) {
        if (event.type === "done") done = event;
        if (event.type === "error") streamError = event;
      }
      if (streamError) {
        const partial: ChatMessage[] = run.text ? [{ role: "assistant", text: run.text }] : [];
        finishRun(run, [...partial, { role: "error", text: translateServerMessage(streamError.error), code: streamError.code }]);
        return;
      }
      if (!done) throw new Error(t("antigravity.connectionClosed"));
      const text = done.text || run.text || t("antigravity.emptyReply");
      finishRun(run, [{ role: "assistant", text }]);
    } catch (error) {
      if (live !== run) return;
      const partial: ChatMessage[] = run.text ? [{ role: "assistant", text: run.text }] : [];
      const message = run.stopped
        ? t("antigravity.stoppedMessage")
        : translateServerMessage(error instanceof Error ? error.message : String(error));
      finishRun(run, [...partial, { role: "error", text: message, code: run.stopped ? "cancelled" : "failed" }]);
    }
  }

  function resizeInput() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  }

  async function refreshHealth() {
    try {
      const res = await fetch("/api/antigravity/health", { cache: "no-store", headers: requestHeaders() });
      health = await res.json().catch(() => null) as Health | null;
    } catch {
      health = null;
    }
  }

  async function refreshProjects() {
    const payload = await api<{ projects?: Project[] }>("/api/projects");
    projects = (payload.projects || []).filter(project => project.available !== false);
  }

  async function refreshModels() {
    try {
      const payload = await api<{ models?: Model[] }>("/api/antigravity/models");
      models = payload.models || [];
    } catch {
      models = [];
    }
    if (selectedModel && !models.some(model => model.id === selectedModel)) {
      selectedModel = "";
      localStorage.setItem(MODEL_KEY, "");
    }
  }

  async function refreshConversations() {
    try {
      const payload = await api<{ conversations?: Conversation[] }>("/api/antigravity/conversations");
      conversations = payload.conversations || [];
      if (!rail.hidden) renderHistory();
    } catch {
      conversations = [];
    }
  }

  async function refresh() {
    notice = "";
    try {
      await Promise.all([refreshHealth(), refreshProjects(), refreshModels(), refreshConversations()]);
    } catch (error) {
      notice = translateServerMessage(error instanceof Error ? error.message : String(error));
    }
    render();
  }

  function renderPluginList(payload: PluginList) {
    pluginContent.replaceChildren();
    const entries = Array.isArray(payload.entries) ? payload.entries : null;
    if (entries && !entries.length) {
      const empty = document.createElement("p");
      empty.className = "agy-plugin-empty";
      empty.textContent = t("antigravity.pluginsEmpty");
      pluginContent.append(empty);
      return;
    }
    if (entries?.length) {
      const list = document.createElement("div");
      list.className = "agy-plugin-list";
      for (const plugin of entries) {
        const row = document.createElement("div");
        row.className = "agy-plugin-row";
        const name = document.createElement("strong");
        name.textContent = plugin.name;
        const meta = document.createElement("small");
        meta.textContent = [plugin.version, plugin.enabled === undefined ? "" : plugin.enabled ? t("antigravity.pluginEnabled") : t("antigravity.pluginDisabled")].filter(Boolean).join(" · ");
        row.append(name, meta);
        list.append(row);
      }
      pluginContent.append(list);
      return;
    }
    const pre = document.createElement("pre");
    pre.className = "agy-plugin-raw";
    pre.textContent = payload.raw?.trim() || t("antigravity.pluginsEmpty");
    pluginContent.append(pre);
  }

  async function openPlugins() {
    closeComposerPopovers();
    pluginLayer.hidden = false;
    pluginContent.replaceChildren();
    const loading = document.createElement("p");
    loading.className = "agy-plugin-loading";
    loading.textContent = t("antigravity.pluginsLoading");
    pluginContent.append(loading);
    root.querySelector<HTMLElement>(".agy-plugin-panel")?.focus?.();
    const request = ++pluginRequest;
    try {
      const payload = await api<PluginList>("/api/antigravity/plugins");
      if (request !== pluginRequest) return;
      renderPluginList(payload);
    } catch (error) {
      if (request !== pluginRequest) return;
      pluginContent.replaceChildren();
      const failure = document.createElement("p");
      failure.className = "agy-plugin-error";
      failure.textContent = translateServerMessage(error instanceof Error ? error.message : String(error));
      pluginContent.append(failure);
    }
  }

  function closePlugins() {
    if (pluginLayer.hidden) return;
    pluginRequest += 1;
    pluginLayer.hidden = true;
    plusButton.focus({ preventScroll: true });
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    void submit();
  });
  input.addEventListener("input", () => {
    resizeInput();
    renderStatus();
  });
  input.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submit();
    }
  });
  cancel.addEventListener("click", stopRun);
  menuButton.addEventListener("click", openHistory);
  root.querySelector<HTMLButtonElement>("[data-agy-close-history]")!.addEventListener("click", closeHistory);
  root.querySelector<HTMLButtonElement>("[data-agy-new]")!.addEventListener("click", startNewChat);
  root.querySelector<HTMLButtonElement>("[data-agy-app-menu]")!.addEventListener("click", () => {
    closeHistory();
    window.dispatchEvent(new CustomEvent("devmoter:open-workspace-nav"));
  });
  scrim.addEventListener("click", closeHistory);
  root.querySelector<HTMLButtonElement>("[data-agy-open-integrations]")!.addEventListener("click", () => options.onIntegrations?.());
  plusButton.addEventListener("click", () => {
    const open = plusMenu.hidden;
    closeComposerPopovers();
    plusMenu.hidden = !open;
    plusButton.setAttribute("aria-expanded", String(open));
  });
  chipButton.addEventListener("click", () => {
    const open = modelPicker.hidden;
    closeComposerPopovers();
    modelPicker.hidden = !open;
    chipButton.setAttribute("aria-expanded", String(open));
  });
  root.querySelector<HTMLButtonElement>("[data-agy-plugins-open]")!.addEventListener("click", () => void openPlugins());
  for (const close of root.querySelectorAll<HTMLButtonElement>("[data-agy-close-plugins]")) {
    close.addEventListener("click", closePlugins);
  }
  for (const example of root.querySelectorAll<HTMLButtonElement>("[data-agy-example]")) {
    example.addEventListener("click", () => {
      input.value = example.textContent?.trim() || "";
      resizeInput();
      renderStatus();
      input.focus({ preventScroll: true });
    });
  }
  root.addEventListener("click", event => {
    const target = event.target as HTMLElement | null;
    if (!target?.closest("[data-agy-plus-menu]") && !target?.closest("[data-agy-plus]") && !target?.closest("[data-agy-model-picker]") && !target?.closest("[data-agy-model-chip]")) {
      closeComposerPopovers();
    }
  });
  root.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    if (!pluginLayer.hidden) closePlugins();
    else if (!plusMenu.hidden || !modelPicker.hidden) closeComposerPopovers();
    else if (!rail.hidden) closeHistory();
  });
  window.addEventListener("devmoter:close-chat-history", closeHistory);
  resizeInput();
  renderModelPicker();
  // The shell calls refresh when Antigravity becomes the active surface.
  return { refresh };
}
