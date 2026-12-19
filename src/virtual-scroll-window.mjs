/**
 * Pure variable-height virtual list windowing engine (FX04).
 *
 * Keeps DOM node count bounded to visible items + overscan for 10,000+
 * messages or 1,000+ sessions, while supporting streaming tail-follow and
 * manual scroll preservation when older history pages are prepended.
 */

export const DEFAULT_ESTIMATED_HEIGHT = 72;
export const DEFAULT_OVERSCAN = 6;
export const DEFAULT_TAIL_THRESHOLD_PX = 48;

/**
 * Computes prefix offsets and total height for a list of item heights.
 */
export function buildOffsets(heights, estimatedHeight = DEFAULT_ESTIMATED_HEIGHT) {
  const safeEst = Number.isFinite(estimatedHeight) && estimatedHeight > 0
    ? estimatedHeight
    : DEFAULT_ESTIMATED_HEIGHT;
  const count = Array.isArray(heights) ? heights.length : 0;
  const offsets = new Float64Array(count + 1);
  for (let i = 0; i < count; i += 1) {
    const h = heights[i];
    offsets[i + 1] = offsets[i] + (Number.isFinite(h) && h > 0 ? h : safeEst);
  }
  return offsets;
}

function findIndexAtOffset(offsets, targetOffset) {
  const count = offsets.length - 1;
  if (count <= 0) return 0;
  let low = 0;
  let high = count - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] <= targetOffset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low;
}

/**
 * Computes the visible item window plus overscan and spacer heights.
 */
export function computeVirtualWindow({
  heights,
  scrollTop = 0,
  viewportHeight = 600,
  overscan = DEFAULT_OVERSCAN,
  estimatedHeight = DEFAULT_ESTIMATED_HEIGHT
}) {
  const count = Array.isArray(heights) ? heights.length : 0;
  if (count === 0) {
    return {
      startIndex: 0,
      endIndex: -1,
      visibleCount: 0,
      totalHeight: 0,
      topSpacer: 0,
      bottomSpacer: 0
    };
  }
  const safeScrollTop = Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0);
  const safeViewport = Math.max(1, Number.isFinite(viewportHeight) ? viewportHeight : 600);
  const safeOverscan = Math.max(0, Math.floor(Number.isFinite(overscan) ? overscan : DEFAULT_OVERSCAN));

  const offsets = buildOffsets(heights, estimatedHeight);
  const totalHeight = offsets[count];
  const firstVisible = findIndexAtOffset(offsets, safeScrollTop);
  const lastVisible = findIndexAtOffset(offsets, safeScrollTop + safeViewport);

  const startIndex = Math.max(0, firstVisible - safeOverscan);
  const endIndex = Math.min(count - 1, lastVisible + safeOverscan);
  const topSpacer = offsets[startIndex];
  const bottomSpacer = Math.max(0, totalHeight - offsets[endIndex + 1]);

  return {
    startIndex,
    endIndex,
    visibleCount: endIndex - startIndex + 1,
    totalHeight,
    topSpacer,
    bottomSpacer
  };
}

/**
 * Returns true when the scroll container is close enough to the bottom
 * to continue following streamed messages.
 */
export function shouldFollowTail({
  scrollTop,
  viewportHeight,
  totalHeight,
  thresholdPx = DEFAULT_TAIL_THRESHOLD_PX
}) {
  if (!Number.isFinite(totalHeight) || !Number.isFinite(viewportHeight)) return true;
  const maxScroll = Math.max(0, totalHeight - viewportHeight);
  const safeScroll = Number.isFinite(scrollTop) ? scrollTop : maxScroll;
  const distanceFromBottom = maxScroll - safeScroll;
  return distanceFromBottom <= Math.max(0, thresholdPx);
}

/**
 * Returns the next scrollTop after appending content while preserving
 * manual scroll position when the user has scrolled away from the bottom.
 */
export function nextScrollTopForAppend({
  wasFollowingTail,
  previousScrollTop,
  nextTotalHeight,
  viewportHeight
}) {
  if (wasFollowingTail) {
    return Math.max(0, nextTotalHeight - viewportHeight);
  }
  return Math.max(0, Number.isFinite(previousScrollTop) ? previousScrollTop : 0);
}

/**
 * Preserves the user's visible anchor when older history pages are prepended.
 */
export function computePrependedScrollTop(previousScrollTop, previousTotalHeight, nextTotalHeight) {
  const safePrev = Math.max(0, Number.isFinite(previousScrollTop) ? previousScrollTop : 0);
  const delta = Math.max(0, nextTotalHeight - previousTotalHeight);
  return safePrev + delta;
}
