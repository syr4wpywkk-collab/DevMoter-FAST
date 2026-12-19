import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyViewport,
  cycleActivePane,
  defaultLayout,
  layoutStorageKey,
  loadLayout,
  normalizeRatios,
  parseLayout,
  resizePaneByStep,
  saveLayout,
  toggleDrawer
} from "../src/split-pane-layout.mjs";
import {
  computePrependedScrollTop,
  computeVirtualWindow,
  nextScrollTopForAppend,
  shouldFollowTail
} from "../src/virtual-scroll-window.mjs";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    _map: map
  };
}

test("classifyViewport maps 320/390/768/1280px breakpoints", () => {
  assert.equal(classifyViewport(320), "mobile");
  assert.equal(classifyViewport(390), "mobile");
  assert.equal(classifyViewport(768), "tablet");
  assert.equal(classifyViewport(1023), "tablet");
  assert.equal(classifyViewport(1280), "desktop");
  assert.equal(classifyViewport(Number.NaN), "mobile");
});

test("parseLayout restores defaults on corrupted or invalid payloads", () => {
  const expected = defaultLayout("desktop");
  assert.deepEqual(parseLayout("{not-json", "desktop"), expected);
  assert.deepEqual(parseLayout("", "desktop"), expected);
  assert.deepEqual(parseLayout(null, "desktop"), expected);
  assert.deepEqual(parseLayout(JSON.stringify({ version: 99, activePane: "chat" }), "desktop"), expected);
  assert.deepEqual(
    parseLayout(JSON.stringify({ version: 1, activePane: "unknown", drawerPane: "nope", ratios: { history: -1 } }), "desktop"),
    expected
  );
});

test("loadLayout and saveLayout persist layouts per device class", () => {
  const storage = createMemoryStorage();
  const desktop = resizePaneByStep(defaultLayout("desktop"), "history", 0.08);
  assert.equal(saveLayout(storage, desktop), true);

  const mobile = toggleDrawer(defaultLayout("mobile"), "reference");
  assert.equal(saveLayout(storage, mobile), true);

  assert.notEqual(layoutStorageKey("desktop"), layoutStorageKey("mobile"));

  const loadedDesktop = loadLayout(storage, 1280);
  const loadedMobile = loadLayout(storage, 390);
  assert.equal(loadedDesktop.mode, "split-3");
  assert.ok(loadedDesktop.ratios.history > defaultLayout("desktop").ratios.history);
  assert.equal(loadedMobile.mode, "single");
  assert.equal(loadedMobile.drawerOpen, true);
  assert.equal(loadedMobile.drawerPane, "reference");
});

test("normalizeRatios clamps out-of-range ratios and sums near 1", () => {
  const ratios = normalizeRatios({ history: 0.01, chat: 5, reference: 0.01 });
  const sum = ratios.history + ratios.chat + ratios.reference;
  assert.ok(Math.abs(sum - 1) < 0.002);
  assert.ok(ratios.history >= 0.12);
  assert.ok(ratios.reference >= 0.12);
  assert.ok(ratios.chat <= 0.76);
});

test("keyboard pane cycling and drawer switching work deterministically", () => {
  let layout = defaultLayout("mobile");
  assert.equal(layout.activePane, "chat");
  layout = cycleActivePane(layout, 1);
  assert.equal(layout.activePane, "reference");
  layout = cycleActivePane(layout, 1);
  assert.equal(layout.activePane, "history");
  layout = cycleActivePane(layout, -1);
  assert.equal(layout.activePane, "reference");

  layout = toggleDrawer(layout, "history");
  assert.equal(layout.drawerOpen, true);
  assert.equal(layout.drawerPane, "history");
  // Switching drawer pane keeps drawer open
  layout = toggleDrawer(layout, "reference");
  assert.equal(layout.drawerOpen, true);
  assert.equal(layout.drawerPane, "reference");
  // Toggling same pane closes drawer
  layout = toggleDrawer(layout, "reference");
  assert.equal(layout.drawerOpen, false);
});

test("computeVirtualWindow bounds DOM count on 10,000 variable-height messages", () => {
  const heights = Array.from({ length: 10_000 }, (_, i) => 40 + (i % 5) * 28);
  const win = computeVirtualWindow({
    heights,
    scrollTop: 420_000,
    viewportHeight: 800,
    overscan: 6
  });

  assert.ok(win.visibleCount < 40, `expected bounded window, got ${win.visibleCount}`);
  assert.ok(win.startIndex > 0);
  assert.ok(win.endIndex < heights.length - 1);
  assert.ok(win.topSpacer > 0);
  assert.ok(win.bottomSpacer > 0);
  assert.equal(win.totalHeight, heights.reduce((a, b) => a + b, 0));
});

test("computeVirtualWindow handles 1,000 sessions fixture and empty list", () => {
  const empty = computeVirtualWindow({ heights: [] });
  assert.equal(empty.visibleCount, 0);
  assert.equal(empty.endIndex, -1);

  const sessions = Array.from({ length: 1_000 }, () => 56);
  const top = computeVirtualWindow({ heights: sessions, scrollTop: 0, viewportHeight: 560, overscan: 4 });
  assert.equal(top.startIndex, 0);
  assert.ok(top.visibleCount <= 16);

  const bottom = computeVirtualWindow({ heights: sessions, scrollTop: 55_440, viewportHeight: 560, overscan: 4 });
  assert.equal(bottom.endIndex, 999);
  assert.equal(bottom.bottomSpacer, 0);
});

test("tail-follow and scroll preservation on append/prepend", () => {
  assert.equal(shouldFollowTail({ scrollTop: 960, viewportHeight: 400, totalHeight: 1400, thresholdPx: 48 }), true);
  assert.equal(shouldFollowTail({ scrollTop: 500, viewportHeight: 400, totalHeight: 1400, thresholdPx: 48 }), false);

  assert.equal(
    nextScrollTopForAppend({ wasFollowingTail: true, previousScrollTop: 960, nextTotalHeight: 1600, viewportHeight: 400 }),
    1200
  );
  assert.equal(
    nextScrollTopForAppend({ wasFollowingTail: false, previousScrollTop: 500, nextTotalHeight: 1600, viewportHeight: 400 }),
    500
  );
  assert.equal(computePrependedScrollTop(500, 1400, 2200), 1300);
});
