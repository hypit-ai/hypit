import { useEffect, useRef } from "react";
import { isNleClipboardBlocked } from "./shortcuts.js";

const mime = "application/x-hypit-clips";

export function useClipClipboard(options: {
  readonly available: boolean;
  readonly canCopy: boolean;
  readonly canCut: boolean;
  readonly copy: (token: string, cut: boolean) => void;
  readonly paste: (token: string) => void;
}) {
  const current = useRef(options); current.current = options;
  useEffect(() => {
    const ownsEvent = (event: ClipboardEvent) => current.current.available && !isNleClipboardBlocked(event);
    const hasDomTextSelection = () => {
      const sel = window.getSelection();
      return sel !== null && !sel.isCollapsed && sel.toString().length > 0;
    };
    const copy = (event: ClipboardEvent) => {
      const isCut = event.type === "cut";
      const allowed = isCut ? current.current.canCut : current.current.canCopy;
      if (!ownsEvent(event) || !allowed || !event.clipboardData || hasDomTextSelection()) return;
      const token = crypto.randomUUID();
      event.preventDefault(); event.clipboardData.setData(mime, token);
      current.current.copy(token, isCut);
    };
    const paste = (event: ClipboardEvent) => {
      if (!ownsEvent(event)) return;
      const token = event.clipboardData?.getData(mime);
      if (!token) return;
      event.preventDefault(); current.current.paste(token);
    };
    window.addEventListener("copy", copy); window.addEventListener("cut", copy); window.addEventListener("paste", paste);
    return () => { window.removeEventListener("copy", copy); window.removeEventListener("cut", copy); window.removeEventListener("paste", paste); };
  }, []);
}
