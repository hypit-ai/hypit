import {
  describeGroupSelection,
  directionalSelection,
  editableSelection,
  selectionAtFrame,
  type TimelineIndex,
} from "@hypit/nle/timeline";
import { nleT } from "./i18n.js";

export { directionalSelection, editableSelection, selectionAtFrame };

export function resolveGroupSelection(index: TimelineIndex, ids: readonly string[]) {
  const desc = describeGroupSelection(index, ids);
  if (desc === undefined) return undefined;
  if (desc.kind === "unlink") {
    return {
      kind: "unlink" as const,
      id: desc.id,
      label: desc.wholeGroup ? nleT("selection.unlink") : nleT("selection.removeFromGroup"),
      disabled: desc.disabled,
    };
  }
  return {
    kind: "link" as const,
    label: nleT("selection.link"),
    disabled: desc.disabled,
    hint: desc.partial ? nleT("selection.linkPartialHint") : undefined,
  };
}
