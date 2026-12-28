const overlay = '[role="menu"],[role="dialog"],[role="alertdialog"],[role="listbox"]';
const editableField = 'input:not([type="range"],[type="checkbox"],[type="radio"],[type="button"],[type="submit"],[type="reset"],[type="file"],[type="color"]),textarea,select,[contenteditable]:not([contenteditable="false"]),[role="combobox"],[role="textbox"],[role="spinbutton"]';
const pointerControls = 'button,a,input[type="range"],input[type="checkbox"],input[type="radio"],[role="button"],[role="slider"],[role="tab"],[role="switch"],[role="checkbox"]';

export function isLibraryGridTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".library-grid") !== null;
}

export function isNleEditingBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || !document.querySelector(".nle-workspace.nle-active")) return true;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest(editableField)) return true;
  return document.querySelector(overlay) !== null;
}

export function isNleClipboardBlocked(event: ClipboardEvent): boolean {
  if (event.defaultPrevented || !document.querySelector(".nle-workspace.nle-active")) return true;
  const target = event.target instanceof Element ? event.target : null;
  const active = document.activeElement instanceof Element ? document.activeElement : null;
  if (target?.closest(editableField) || active?.closest(editableField)) return true;
  if (isLibraryGridTarget(target) || isLibraryGridTarget(active)) return true;
  return document.querySelector(overlay) !== null;
}

export function isNleShortcutBlocked(event: KeyboardEvent): boolean {
  if (isNleEditingBlocked(event)) return true;
  // Space is always global Play/Pause outside text fields and overlays — never trapped by focused buttons/tabs/sliders.
  if (event.code === "Space") return false;
  const target = event.target instanceof Element ? event.target : null;
  // Keep native directional navigation for controls reached with the keyboard.
  if (target?.closest('button,a,[role="button"],[role="slider"],[role="tab"],[role="switch"],[role="checkbox"]')
    && (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End")) return true;
  return false;
}

/** Release pointer-acquired control focus (including SVG-swapping icon buttons and topbar tabs). */
export function releasePointerControlFocus(target: EventTarget | null): void {
  if (document.querySelector(overlay)) return;
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const fromTarget = target instanceof Element ? target.closest<HTMLElement>(pointerControls) : null;
  const control = fromTarget && fromTarget === active
    ? fromTarget
    : active?.matches(pointerControls) ? active : null;
  if (!control || control.closest('.library-grid,[aria-expanded="true"],[data-popup-open]')) return;
  control.blur();
}
