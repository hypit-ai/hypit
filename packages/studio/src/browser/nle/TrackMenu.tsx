import { ContextMenu } from "@base-ui/react/context-menu";
import type { NleStudioClosableGap } from "@hypit/nle/session/protocol";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { createLucideIcon, FoldHorizontal } from "lucide-react";
import { useNleT } from "./i18n.js";

const CloseAllGaps = createLucideIcon("CloseAllGaps", [
  ["path", { d: "M2 7h6M5 4l3 3-3 3M22 7h-6m3-3-3 3 3 3", key: "top" }],
  ["path", { d: "M2 17h6m-3-3 3 3-3 3M22 17h-6m3-3-3 3 3 3", key: "bottom" }],
  ["path", { d: "M12 3v2m0 6v2m0 6v2", key: "center" }],
]);

export function TrackMenu({ at, gaps, onCloseGap }: {
  readonly at: number;
  readonly gaps: readonly NleStudioClosableGap[];
  readonly onCloseGap: (positions: readonly ExactTemporalValue[]) => void;
}) {
  const t = useNleT();
  const targetGap = gaps.find(gap => at >= gap.startFrame && at < gap.endFrame);
  return <>
    <ContextMenu.Item className="dropdown-item" disabled={targetGap === undefined} onClick={() => { if (targetGap !== undefined) onCloseGap([targetGap.at]); }}><FoldHorizontal size={16}/>{t("trackMenu.closeGap")}</ContextMenu.Item>
    <ContextMenu.Item className="dropdown-item" disabled={gaps.length === 0}
      onClick={() => onCloseGap(gaps.toReversed().map(gap => gap.at))}><CloseAllGaps size={16}/>{t("trackMenu.closeAllGaps")}</ContextMenu.Item>
  </>;
}
