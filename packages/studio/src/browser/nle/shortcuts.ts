const overlay = '[role="menu"],[role="dialog"],[role="alertdialog"],[role="listbox"]';
const controls = 'button,a.button,input[type="range"]';

export function isLibraryGridTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".library-grid") !== null;
}

export function isNleEditingBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || !document.querySelector(".nle-workspace.nle-active")) return true;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="combobox"],[role="textbox"],[role="spinbutton"]')) return true;
  return document.querySelector(overlay) !== null;
}

export function isNleShortcutBlocked(event: KeyboardEvent): boolean {
  if (isNleEditingBlocked(event)) return true;
  const target = event.target instanceof Element ? event.target : null;
  // Keep native activation and navigation for controls reached with the keyboard.
  if (target?.closest('button,a,[role="button"]:not([data-clip-id]),[role="slider"],[role="tab"],[role="switch"],[role="checkbox"]')
    && (event.code === "Space" || event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End")) return true;
  return false;
}

/** Release only the clicked editor control. Keyboard focus and open popup triggers stay put. */
export function releasePointerControlFocus(target: EventTarget | null): void {
  if (!(target instanceof Element)) return;
  const control = target.closest<HTMLElement>(controls);
  if (!control || control !== document.activeElement || !control.closest(".nle-workspace.nle-active")
    || control.closest('.library-grid,[aria-expanded="true"],[data-popup-open]') || document.querySelector(overlay)) return;
  control.blur();
}
