export const DEFAULT_ESTIMATED_HEIGHT: number;
export const DEFAULT_OVERSCAN: number;
export const DEFAULT_TAIL_THRESHOLD_PX: number;

export interface VirtualWindowInput {
  heights: readonly number[];
  scrollTop?: number;
  viewportHeight?: number;
  overscan?: number;
  estimatedHeight?: number;
}

export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  visibleCount: number;
  totalHeight: number;
  topSpacer: number;
  bottomSpacer: number;
}

export function buildOffsets(heights: readonly number[], estimatedHeight?: number): Float64Array;
export function computeVirtualWindow(input: VirtualWindowInput): VirtualWindow;
export function shouldFollowTail(input: {
  scrollTop: number;
  viewportHeight: number;
  totalHeight: number;
  thresholdPx?: number;
}): boolean;
export function nextScrollTopForAppend(input: {
  wasFollowingTail: boolean;
  previousScrollTop: number;
  nextTotalHeight: number;
  viewportHeight: number;
}): number;
export function computePrependedScrollTop(
  previousScrollTop: number,
  previousTotalHeight: number,
  nextTotalHeight: number
): number;
