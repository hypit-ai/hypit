import { startEdgeAutoScroll } from "./edge-auto-scroll.js";

type Cancellation = "escape" | "pointercancel" | "interrupted" | "scope";

const activeGestures = new WeakMap<Window, () => void>();

/** Settle an active field before a pointer edit without transferring keyboard focus to the drag handle. */
export function blurPointerEditFocus(target: Element): void {
  const focused = target.ownerDocument.activeElement;
  if (focused instanceof HTMLElement || focused instanceof SVGElement) focused.blur();
}

/** Own a primary pointer from press to release, even when the browser retargets its events. */
export function trackPointerGesture(target: Element, pointerId: number, {
  move, release, cancel,
}: {
  move(event: PointerEvent): void;
  release(event: PointerEvent): void;
  cancel(reason: Cancellation): void;
}): () => void {
  const document = target.ownerDocument;
  const window = document.defaultView!;
  activeGestures.get(window)?.();
  const listeners = new AbortController();
  const options = { capture: true, signal: listeners.signal };
  const finish = (action: () => void) => {
    if (listeners.signal.aborted) return;
    listeners.abort();
    activeGestures.delete(window);
    target.removeAttribute("data-pointer-dragging");
    try {
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    } catch {
      // Capture may already have been released by the browser.
    }
    action();
  };
  const stop = () => finish(() => cancel("scope"));
  const interrupt = () => finish(() => cancel("interrupted"));
  activeGestures.set(window, stop);
  window.addEventListener("pointermove", event => {
    if (event.pointerId !== pointerId) return;
    // Fast flick-releases on macOS/trackpads can report buttons === 0 on pointermove
    // right before pointerup; treat primary button release as commit, never cancel.
    if ((event.buttons & 1) === 0) finish(() => release(event));
    else move(event);
  }, options);
  window.addEventListener("pointerup", event => {
    if (event.pointerId === pointerId) finish(() => release(event));
  }, options);
  window.addEventListener("pointercancel", event => {
    if (event.pointerId === pointerId) finish(() => cancel("pointercancel"));
  }, options);
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    finish(() => cancel("escape"));
  }, options);
  window.addEventListener("blur", interrupt, { signal: listeners.signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) interrupt();
  }, { signal: listeners.signal });
  // Capture keeps the browser routing to this element when it can. Window listeners
  // keep ownership if the element moves, is replaced, or capture is rejected mid-gesture.
  try {
    target.setPointerCapture(pointerId);
  } catch {
    // Window capture-phase listeners still own the pointer through release.
  }
  target.setAttribute("data-pointer-dragging", "");
  return stop;
}

type Handlers = Parameters<typeof trackPointerGesture>[2];
type Scrolling = Omit<Parameters<typeof startEdgeAutoScroll>[0], "pointer">;

/** Sample moves at display cadence. Release always uses the actual final event, even between paints. */
export function trackScrollingGesture(target: Element, pointerId: number, handlers: Handlers, scroll: Scrolling) {
  let pointer: PointerEvent | undefined, animation: number | undefined;
  const stopScrolling = startEdgeAutoScroll({
    ...scroll,
    pointer: () => ({ x: pointer!.clientX, y: pointer!.clientY }),
    active: () => pointer !== undefined && (scroll.active?.() ?? true),
  });
  function finish() {
    if (animation !== undefined) cancelAnimationFrame(animation);
    stopScrolling();
  }
  return trackPointerGesture(target, pointerId, {
    move(event) {
      pointer = event;
      animation ??= requestAnimationFrame(() => {
        animation = undefined;
        handlers.move(pointer!);
      });
    },
    release(event) { finish(); handlers.release(event); },
    cancel(reason) { finish(); handlers.cancel(reason); },
  });
}
