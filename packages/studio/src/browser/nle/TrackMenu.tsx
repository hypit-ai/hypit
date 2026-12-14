import { ContextMenu } from "@base-ui/react/context-menu";
import { createLucideIcon, FoldHorizontal } from "lucide-react";
import { useNleT } from "./i18n.js";

const CloseAllGaps = createLucideIcon("CloseAllGaps", [
  ["path", { d: "M2 7h6M5 4l3 3-3 3M22 7h-6m3-3-3 3 3 3", key: "top" }],
  ["path", { d: "M2 17h6m-3-3 3 3-3 3M22 17h-6m3-3-3 3 3 3", key: "bottom" }],
  ["path", { d: "M12 3v2m0 6v2m0 6v2", key: "center" }],
]);

export function TrackMenu({ at, gaps, onCloseGap }: {
  readonly at: number;
  readonly gaps: readonly { readonly start: number; readonly end: number }[];
  readonly onCloseGap: (frames: readonly number[]) => void;
}) {
  const t = useNleT();
  return <>
    <ContextMenu.Item className="dropdown-item" disabled={!gaps.some(gap => at >= gap.start && at < gap.end)} onClick={() => onCloseGap([at])}><FoldHorizontal size={16}/>{t("trackMenu.closeGap")}</ContextMenu.Item>
    <ContextMenu.Item className="dropdown-item" disabled={gaps.length === 0}
      onClick={() => onCloseGap(gaps.toReversed().map(gap => gap.start))}><CloseAllGaps size={16}/>{t("trackMenu.closeAllGaps")}</ContextMenu.Item>
  </>;
}
