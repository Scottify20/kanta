export interface BrowseChromeScrollState {
  hidden: boolean;
  lastScrollY: number;
  scrollAccum: number;
}

export interface BrowseChromeScrollInput {
  rawScrollTop: number;
  clientHeight: number;
  scrollHeight: number;
  chromeHeight: number;
  forceVisible: boolean;
}

/**
 * Computes the next visibility state for the sticky Browse toolbar using directional
 * scroll hysteresis without ever mutating layout dimensions.
 */
export function stepBrowseChromeScroll(
  prev: BrowseChromeScrollState,
  input: BrowseChromeScrollInput,
): BrowseChromeScrollState {
  const maxScroll = Math.max(0, input.scrollHeight - input.clientHeight);
  const y = Math.min(maxScroll, Math.max(0, input.rawScrollTop));
  const safeChromeHeight = Math.max(80, input.chromeHeight || 116);

  if (input.forceVisible || maxScroll < safeChromeHeight + 80) {
    return { hidden: false, lastScrollY: y, scrollAccum: 0 };
  }

  // Keep chrome visible while still within its initial natural flow slot so no blank gap appears.
  if (y <= safeChromeHeight) {
    return { hidden: false, lastScrollY: y, scrollAccum: 0 };
  }

  const delta = y - prev.lastScrollY;

  // Ignore mobile rubber-band bounce at the bottom boundary.
  if (input.rawScrollTop >= maxScroll - 4 && delta < 0) {
    return { hidden: prev.hidden, lastScrollY: y, scrollAccum: 0 };
  }

  if (Math.abs(delta) < 1) {
    return { ...prev, lastScrollY: y };
  }

  const nextAccum =
    (delta > 0 && prev.scrollAccum < 0) || (delta < 0 && prev.scrollAccum > 0)
      ? delta
      : prev.scrollAccum + delta;

  if (!prev.hidden && y >= safeChromeHeight + 24 && nextAccum >= 36) {
    return { hidden: true, lastScrollY: y, scrollAccum: 0 };
  }

  if (prev.hidden && nextAccum <= -24) {
    return { hidden: false, lastScrollY: y, scrollAccum: 0 };
  }

  return { hidden: prev.hidden, lastScrollY: y, scrollAccum: nextAccum };
}

/**
 * Checks whether a scrollable container is within `thresholdPx` of its bottom edge.
 * Returns false for hidden (`display: none`) containers whose `clientHeight` is 0.
 */
export function isNearScrollBottom(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  thresholdPx = 400,
): boolean {
  if (clientHeight <= 0 || scrollHeight <= 0) {
    return false;
  }
  return scrollHeight - (Math.max(0, scrollTop) + clientHeight) <= thresholdPx;
}
