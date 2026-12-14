import type { NleTimelineAppearance } from "@hypit/nle";
import type { NleStudioDropDestination, NleStudioMediaEntry, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import {
  acceptsTimelinePlacement,
  type TimelinePendingSlot,
  type TransitionTarget,
} from "@hypit/nle/timeline";
import { exactTemporalZero, identityTemporalMap } from "@hypit/temporal/algebra";

export { acceptsTimelinePlacement };

export type MediaDrop = {
  readonly at?: import("@hypit/temporal/algebra").ExactTemporalValue;
  readonly id: string;
  readonly frame: number;
  readonly snapFrame?: number;
  readonly target?: NleStudioDropDestination;
  readonly position?: TimelinePlacementPosition;
  readonly item?: string;
  readonly stackProcess?: string;
  readonly trackProcess?: string;
  readonly busProcess?: string;
  readonly transitionCut?: TransitionTarget;
};

export type TimelinePlacementPosition = {
  readonly contentTop: number;
  readonly pixels: number;
  readonly frame: number;
  readonly durationFrames: number;
};

export type TimelinePlacementDraft = {
  readonly position: TimelinePlacementPosition;
  readonly appearance: NleTimelineAppearance;
  readonly label: string;
  readonly target?: NleStudioDropDestination;
  readonly preview?: NleStudioTimelinePreview;
  readonly shifted?: readonly string[];
  readonly snapFrame?: number;
  readonly blocked?: boolean;
};

export function placementDraftToPendingSlot(id: string, draft: TimelinePlacementDraft, status: TimelinePendingSlot["status"] = "preview"): TimelinePendingSlot {
  return {
    id,
    appearance: draft.appearance,
    label: draft.label,
    frame: draft.position.frame,
    durationFrames: draft.position.durationFrames,
    contentTop: draft.position.contentTop,
    status,
    ...(draft.target === undefined ? {} : { target: draft.target }),
    ...(draft.preview === undefined ? {} : { preview: draft.preview }),
    ...(draft.shifted === undefined ? {} : { shifted: draft.shifted }),
    ...(draft.snapFrame === undefined ? {} : { snapFrame: draft.snapFrame }),
    ...(draft.blocked === undefined ? {} : { blocked: draft.blocked }),
  };
}

export function mediaDragSource(entry: NleStudioMediaEntry): NleStudioTimelinePreview {
  const duration = entry.duration;
  const clock = duration === undefined ? undefined : { duration, sourceTime: identityTemporalMap({ id: "source", duration }) };
  const picture = entry.pictureKind === undefined ? undefined : {
    media: entry.id,
    displayAspectRatio: entry.displayAspectRatio ?? 1,
    ...(entry.pictureVersion === undefined ? {} : { version: entry.pictureVersion }),
    ...(entry.pictureKind === "signal" ? clock : undefined),
  };
  const audio = (entry.kind === "audio" || entry.kind === "audiovisual") && clock !== undefined ? {
    media: entry.id,
    ...clock,
    ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
  } : undefined;
  return {
    start: exactTemporalZero(),
    ...(picture === undefined ? {} : { picture }),
    ...(audio === undefined ? {} : { audio }),
  };
}
