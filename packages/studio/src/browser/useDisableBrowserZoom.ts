import { useEffect } from "react";

export function isBrowserZoomKeyEvent(event: {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly key: string;
  readonly code: string;
}): boolean {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
  return event.key === "+"
    || event.key === "="
    || event.key === "-"
    || event.key === "_"
    || event.key === "0"
    || event.code === "Equal"
    || event.code === "Minus"
    || event.code === "Digit0"
    || event.code === "NumpadAdd"
    || event.code === "NumpadSubtract"
    || event.code === "Numpad0";
}

export function shouldPreventBrowserZoomWheel(event: {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
}): boolean {
  return event.ctrlKey || event.metaKey;
}

/**
 * Single-owner guard disabling browser page zoom across the entire Studio shell
 * (trackpad pinch / Ctrl+wheel, Safari gesture events, and Ctrl/Cmd + +/-/0 shortcuts).
 *
 * Attached on `window` in the bubble phase so in-app zoom surfaces (Canvas stage, Timeline
 * scroller, and document-level workspace shortcuts) run first and still zoom their own viewports.
 */
export function useDisableBrowserZoom(): void {
  useEffect(() => {
    const onWheel = (event: WheelEvent) => {
      if (shouldPreventBrowserZoomWheel(event)) {
        event.preventDefault();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (isBrowserZoomKeyEvent(event)) {
        event.preventDefault();
      }
    };
    const onGesture = (event: Event) => {
      event.preventDefault();
    };

    window.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("gesturestart", onGesture, { passive: false });
    window.addEventListener("gesturechange", onGesture, { passive: false });
    window.addEventListener("gestureend", onGesture, { passive: false });

    return () => {
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("gesturestart", onGesture);
      window.removeEventListener("gesturechange", onGesture);
      window.removeEventListener("gestureend", onGesture);
    };
  }, []);
}
