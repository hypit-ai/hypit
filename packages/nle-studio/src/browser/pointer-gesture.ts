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
    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    action();
  };
  const stop = () => finish(() => cancel("scope"));
  const interrupt = () => finish(() => cancel("interrupted"));
  activeGestures.set(window, stop);
  window.addEventListener("pointermove", event => {
    if (event.pointerId !== pointerId) return;
    if ((event.buttons & 1) === 0) interrupt();
    else move(event);
  }, options);
  window.addEventListener("pointerup", event => {
    if (event.pointerId === pointerId) finish(() => release(event));
  }, options);
  window.addEventListener("pointercancel", event => {
    if (event.pointerId === pointerId) finish(() => cancel("pointercancel"));
  }, options);
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    finish(() => cancel("escape"));
  }, options);
  window.addEventListener("blur", interrupt, { signal: listeners.signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) interrupt();
  }, { signal: listeners.signal });
  // Capture keeps the browser routing to this element when it can. Window listeners
  // keep ownership if the element moves, is replaced, or loses capture mid-gesture.
  target.setPointerCapture(pointerId);
  target.setAttribute("data-pointer-dragging", "");
  return stop;
}
