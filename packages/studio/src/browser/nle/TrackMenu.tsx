import { Menu } from "@base-ui/react/menu";
import { createLucideIcon, FoldHorizontal } from "lucide-react";
import { useMemo } from "react";
import type { VirtualMenuAnchor } from "./ClipMenu.js";
import { useNleT } from "./i18n.js";

const CloseAllGaps = createLucideIcon("CloseAllGaps", [
  ["path", { d: "M2 7h6M5 4l3 3-3 3M22 7h-6m3-3-3 3 3 3", key: "top" }],
  ["path", { d: "M2 17h6m-3-3 3 3-3 3M22 17h-6m3-3-3 3 3 3", key: "bottom" }],
  ["path", { d: "M12 3v2m0 6v2m0 6v2", key: "center" }],
]);

/** Virtual-anchor track gap context menu positioned at arbitrary `(clientX, clientY)` viewport coordinates. */
export function TrackMenu({ anchor, onClose, frame, gaps, onCloseGap }: {
  readonly anchor: VirtualMenuAnchor | undefined;
  readonly onClose: () => void;
  readonly frame: number;
  readonly gaps: readonly { readonly start: number; readonly end: number }[];
  readonly onCloseGap: (frames: readonly number[]) => void;
}) {
  const t = useNleT();
  const open = anchor !== undefined;
  const virtualAnchor = useMemo(() => anchor === undefined ? undefined : ({
    getBoundingClientRect: () => DOMRect.fromRect({ x: anchor.clientX, y: anchor.clientY, width: 0, height: 0 }),
  }), [anchor]);
  return <Menu.Root open={open} onOpenChange={next => { if (!next) onClose(); }}>
    {open && virtualAnchor !== undefined && <Menu.Portal>
      <Menu.Positioner className="dropdown-positioner" anchor={virtualAnchor} side="bottom" align="start" sideOffset={4} collisionPadding={12}>
        <Menu.Popup className="dropdown-content dropdown-menu" data-dropdown-content="" onPointerDown={event => event.stopPropagation()}>
          <Menu.Item className="dropdown-item" disabled={!gaps.some(gap => frame >= gap.start && frame < gap.end)}
            onClick={() => onCloseGap([frame])}><FoldHorizontal size={16}/>{t("trackMenu.closeGap")}</Menu.Item>
          <Menu.Item className="dropdown-item" disabled={gaps.length === 0}
            onClick={() => onCloseGap(gaps.toReversed().map(gap => gap.start))}><CloseAllGaps size={16}/>{t("trackMenu.closeAllGaps")}</Menu.Item>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>}
  </Menu.Root>;
}
