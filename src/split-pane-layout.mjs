/**
 * Responsive split-pane layout state and device-specific persistence (FX04).
 *
 * - Desktop (>= 1024px): 3-pane split (history / chat / reference)
 * - Tablet (768px..1023px): 2-pane split (chat + optional drawer)
 * - Mobile (< 768px, e.g. 320px/390px): single pane + drawer
 *
 * Stored layouts are keyed per device class and validated strictly.
 * Corrupted, partial, or out-of-range payloads fall back to defaults.
 */

export const PANE_IDS = Object.freeze(["history", "chat", "reference"]);

export const DEFAULT_PANE_RATIOS = Object.freeze({
  history: 0.22,
  chat: 0.54,
  reference: 0.24
});

export const MIN_PANE_RATIO = 0.12;
export const MAX_PANE_RATIO = 0.76;
export const KEYBOARD_RESIZE_STEP = 0.04;
export const LAYOUT_STORAGE_PREFIX = "devmoter.layout.v1";

/**
 * Maps a viewport width (and optional orientation) to a device layout class.
 */
export function classifyViewport(width) {
  if (!Number.isFinite(width) || width < 768) return "mobile";
  if (width < 1024) return "tablet";
  return "desktop";
}

export function layoutStorageKey(deviceClass) {
  const safe = deviceClass === "desktop" || deviceClass === "tablet" ? deviceClass : "mobile";
  return `${LAYOUT_STORAGE_PREFIX}.${safe}`;
}

export function defaultLayout(deviceClass = "desktop") {
  const mode = deviceClass === "desktop" ? "split-3" : deviceClass === "tablet" ? "split-2" : "single";
  return {
    version: 1,
    deviceClass: deviceClass === "desktop" || deviceClass === "tablet" ? deviceClass : "mobile",
    mode,
    activePane: "chat",
    drawerOpen: false,
    drawerPane: "history",
    ratios: { ...DEFAULT_PANE_RATIOS }
  };
}

/**
 * Clamps and normalizes pane ratios so they stay within bounds and sum to 1.
 */
export function normalizeRatios(ratios) {
  if (!ratios || typeof ratios !== "object") return { ...DEFAULT_PANE_RATIOS };
  const raw = PANE_IDS.map((id) => {
    const val = Number(ratios[id]);
    if (!Number.isFinite(val) || val <= 0) return null;
    return Math.min(MAX_PANE_RATIO, Math.max(MIN_PANE_RATIO, val));
  });
  if (raw.some((v) => v === null)) return { ...DEFAULT_PANE_RATIOS };
  const total = raw.reduce((sum, v) => sum + v, 0);
  if (!Number.isFinite(total) || total <= 0) return { ...DEFAULT_PANE_RATIOS };
  return {
    history: Number((raw[0] / total).toFixed(4)),
    chat: Number((raw[1] / total).toFixed(4)),
    reference: Number((raw[2] / total).toFixed(4))
  };
}

/**
 * Parses and validates a serialized layout. Returns defaultLayout on corruption.
 */
export function parseLayout(raw, deviceClass = "desktop") {
  const fallback = defaultLayout(deviceClass);
  if (typeof raw !== "string" || raw.trim() === "") return fallback;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1) return fallback;
  const activePane = PANE_IDS.includes(parsed.activePane) ? parsed.activePane : fallback.activePane;
  const drawerPane = parsed.drawerPane === "history" || parsed.drawerPane === "reference"
    ? parsed.drawerPane
    : fallback.drawerPane;
  return {
    version: 1,
    deviceClass: fallback.deviceClass,
    mode: fallback.mode,
    activePane,
    drawerOpen: Boolean(parsed.drawerOpen),
    drawerPane,
    ratios: normalizeRatios(parsed.ratios)
  };
}

export function loadLayout(storage, width) {
  const deviceClass = classifyViewport(width);
  if (!storage || typeof storage.getItem !== "function") return defaultLayout(deviceClass);
  try {
    return parseLayout(storage.getItem(layoutStorageKey(deviceClass)), deviceClass);
  } catch {
    return defaultLayout(deviceClass);
  }
}

export function saveLayout(storage, layout) {
  if (!storage || typeof storage.setItem !== "function" || !layout) return false;
  const deviceClass = layout.deviceClass === "desktop" || layout.deviceClass === "tablet"
    ? layout.deviceClass
    : "mobile";
  const normalized = {
    version: 1,
    deviceClass,
    activePane: PANE_IDS.includes(layout.activePane) ? layout.activePane : "chat",
    drawerOpen: Boolean(layout.drawerOpen),
    drawerPane: layout.drawerPane === "reference" ? "reference" : "history",
    ratios: normalizeRatios(layout.ratios)
  };
  try {
    storage.setItem(layoutStorageKey(deviceClass), JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

/**
 * Keyboard alternative to drag-and-drop divider resizing.
 * Shifts `delta` ratio between `paneId` and the chat pane (or adjacent pane).
 */
export function resizePaneByStep(layout, paneId, delta = KEYBOARD_RESIZE_STEP) {
  if (!layout || !PANE_IDS.includes(paneId) || !Number.isFinite(delta) || delta === 0) {
    return layout;
  }
  const current = normalizeRatios(layout.ratios);
  const partner = paneId === "chat" ? "history" : "chat";
  const nextPane = Math.min(MAX_PANE_RATIO, Math.max(MIN_PANE_RATIO, current[paneId] + delta));
  const applied = nextPane - current[paneId];
  const nextPartner = Math.min(MAX_PANE_RATIO, Math.max(MIN_PANE_RATIO, current[partner] - applied));
  const ratios = normalizeRatios({
    ...current,
    [paneId]: nextPane,
    [partner]: nextPartner
  });
  return { ...layout, ratios };
}

/**
 * Keyboard-friendly focus cycling across panes.
 */
export function cycleActivePane(layout, direction = 1) {
  const step = direction < 0 ? -1 : 1;
  const index = PANE_IDS.indexOf(layout.activePane);
  const nextIndex = (Math.max(0, index) + step + PANE_IDS.length) % PANE_IDS.length;
  return { ...layout, activePane: PANE_IDS[nextIndex] };
}

export function toggleDrawer(layout, drawerPane) {
  if (drawerPane && drawerPane !== "history" && drawerPane !== "reference") return layout;
  if (drawerPane && layout.drawerOpen && layout.drawerPane !== drawerPane) {
    return { ...layout, drawerPane, drawerOpen: true };
  }
  return {
    ...layout,
    drawerPane: drawerPane || layout.drawerPane,
    drawerOpen: !layout.drawerOpen
  };
}
