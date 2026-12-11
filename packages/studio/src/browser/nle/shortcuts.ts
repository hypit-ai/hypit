const TEXT_ENTRY_SELECTOR = [
  'input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="color"])',
  "textarea",
  "select",
  '[contenteditable="true"]',
  '[role="combobox"]',
  '[role="textbox"]',
  '[role="spinbutton"]',
].join(",");

const OPEN_OVERLAY_SELECTOR = '[role="menu"],[role="dialog"],[role="listbox"]';
const POINTER_CONTROL_SELECTOR = 'button,a.button,input[type="range"]';
const OPEN_POPUP_TRIGGER_SELECTOR = '[aria-expanded="true"],[data-popup-open]';

/**
 * Single source of truth for whether a keyboard event belongs to a text/form input
 * or an open modal/menu overlay rather than NLE workspace shortcuts.
 */
export function isNleShortcutBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing) return true;
  const target = event.target instanceof Element ? event.target : null;
  if (target !== null && target.closest(TEXT_ENTRY_SELECTOR) !== null) return true;
  if (document.querySelector(OPEN_OVERLAY_SELECTOR) !== null) return true;
  return false;
}

/** Whether focus is currently inside the media library grid (guards destructive/select-all timeline keys). */
export function isLibraryGridTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".library-grid") !== null;
}

/**
 * Blur a non-overlay button when Space or another global transport shortcut fires, so a
 * keyboard-focused button can never activate on keyup alongside transport playback.
 */
export function blurActiveButtonOutsideOverlay(): void {
  if (document.querySelector(OPEN_OVERLAY_SELECTOR) !== null) return;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return;
  if (active.closest(OPEN_OVERLAY_SELECTOR) !== null || active.closest(".library-grid") !== null) return;
  if (active.matches('button,a.button')) active.blur();
}

/**
 * Single pointer-focus owner for NLE controls: releases focus from buttons and range sliders
 * after a pointer click/drag completes (while letting prior text inputs blur & commit naturally
 * on mousedown, and preserving focus inside open overlays/popups and the media library grid).
 */
export function releasePointerControlFocus(target: EventTarget | null): void {
  if (document.querySelector(OPEN_OVERLAY_SELECTOR) !== null) return;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) return;
  if (active.closest(OPEN_OVERLAY_SELECTOR) !== null || active.closest(".library-grid") !== null) return;
  if (active.matches(OPEN_POPUP_TRIGGER_SELECTOR) || active.closest(OPEN_POPUP_TRIGGER_SELECTOR) !== null) return;
  const clickedControl = target instanceof Element ? target.closest(POINTER_CONTROL_SELECTOR) : null;
  if (active.matches(POINTER_CONTROL_SELECTOR)
    && (clickedControl === null || clickedControl === active || clickedControl.contains(active))) {
    active.blur();
  }
}
