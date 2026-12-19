export type PaneId = "history" | "chat" | "reference";
export type DeviceClass = "mobile" | "tablet" | "desktop";
export type LayoutMode = "single" | "split-2" | "split-3";

export interface PaneRatios {
  history: number;
  chat: number;
  reference: number;
}

export interface SplitPaneLayout {
  version: 1;
  deviceClass: DeviceClass;
  mode: LayoutMode;
  activePane: PaneId;
  drawerOpen: boolean;
  drawerPane: "history" | "reference";
  ratios: PaneRatios;
}

export const PANE_IDS: readonly PaneId[];
export const DEFAULT_PANE_RATIOS: Readonly<PaneRatios>;
export const MIN_PANE_RATIO: number;
export const MAX_PANE_RATIO: number;
export const KEYBOARD_RESIZE_STEP: number;
export const LAYOUT_STORAGE_PREFIX: string;

export function classifyViewport(width: number): DeviceClass;
export function layoutStorageKey(deviceClass: DeviceClass): string;
export function defaultLayout(deviceClass?: DeviceClass): SplitPaneLayout;
export function normalizeRatios(ratios: Partial<PaneRatios> | null | undefined): PaneRatios;
export function parseLayout(raw: string | null | undefined, deviceClass?: DeviceClass): SplitPaneLayout;
export function loadLayout(storage: Pick<Storage, "getItem"> | null | undefined, width: number): SplitPaneLayout;
export function saveLayout(storage: Pick<Storage, "setItem"> | null | undefined, layout: SplitPaneLayout): boolean;
export function resizePaneByStep(layout: SplitPaneLayout, paneId: PaneId, delta?: number): SplitPaneLayout;
export function cycleActivePane(layout: SplitPaneLayout, direction?: number): SplitPaneLayout;
export function toggleDrawer(layout: SplitPaneLayout, drawerPane?: "history" | "reference"): SplitPaneLayout;
