/**
 * Single-owner guard against browser horizontal swipe history navigation
 * (Chrome macOS HistorySwiper / Safari swipe-back & forward) across Studio.
 *
 * CSS `overscroll-behavior-x: none` handles most compositor cases, while this
 * boundary wheel guard consumes unscrollable horizontal wheel gestures so
 * macOS AppKit/Chromium never receives an unconsumed horizontal overscroll.
 */
export function shouldPreventHorizontalHistorySwipe(event: {
  readonly defaultPrevented: boolean;
  readonly ctrlKey: boolean;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly target: EventTarget | null;
}): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.deltaX === 0) return false;
  if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return false;

  let node = event.target instanceof Element ? event.target : null;
  while (node !== null) {
    const maxScrollLeft = node.scrollWidth - node.clientWidth;
    if (maxScrollLeft > 1) {
      const scrollable = node instanceof HTMLInputElement
        || node instanceof HTMLTextAreaElement
        || (() => {
          const overflowX = getComputedStyle(node).overflowX;
          return overflowX === "auto" || overflowX === "scroll";
        })();
      if (scrollable) {
        const canScroll = event.deltaX < 0
          ? node.scrollLeft > 0
          : node.scrollLeft < maxScrollLeft - 1;
        return !canScroll;
      }
    }
    node = node.parentElement;
  }
  return true;
}

export function installHorizontalHistorySwipeGuard(): () => void {
  const onWheel = (event: WheelEvent) => {
    if (shouldPreventHorizontalHistorySwipe(event)) {
      event.preventDefault();
    }
  };
  window.addEventListener("wheel", onWheel, { passive: false });
  return () => window.removeEventListener("wheel", onWheel);
}
