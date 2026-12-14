import type { NleTimelineScene, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { exactTemporalZero, identityTemporalMap } from "@hypit/temporal/algebra";
import type { NleStudioDropDestination, NleStudioMediaEntry, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import { rulerHeight } from "./timelineGeometry.js";
import { readVerticalMaxScrollTop, readVerticalScrollTop, writeVerticalScrollTop } from "./timeline-camera.js";

export type TransitionCut = {
  readonly frame: number;
  readonly track: string;
  readonly outgoing: string;
  readonly incoming: string;
  readonly transition?: string;
  readonly endFrame?: number;
};

export type MediaDrop = {
  readonly at?: import("@hypit/temporal/algebra").ExactTemporalValue;
  readonly id: string;
  readonly frame: number;
  readonly snapFrame?: number;
  readonly target?: NleStudioDropDestination;
  readonly position?: TimelinePlacementPosition;
  readonly item?: string;
  readonly trackProcess?: string;
  readonly busProcess?: string;
  readonly transitionCut?: TransitionCut;
};

export type TimelinePlacementPosition = {
  readonly left: number;
  readonly top: number;
  readonly pixels: number;
  readonly frame: number;
  readonly durationFrames: number;
};

export type TimelinePlacementDraft = {
  readonly id?: string;
  readonly position: TimelinePlacementPosition;
  readonly role: NleTimelineSceneTrack["role"];
  readonly label: string;
  readonly target?: NleStudioDropDestination;
  readonly preview?: NleStudioTimelinePreview;
  readonly shifted?: readonly string[];
  readonly snapFrame?: number;
  readonly blocked?: boolean;
  readonly pending?: boolean;
};

export function mediaDragSource(entry: NleStudioMediaEntry): NleStudioTimelinePreview {
  const duration = entry.duration;
  const clock = duration === undefined ? undefined : { duration, sourceTime: identityTemporalMap({ id: "source", duration }) };
  const picture = entry.pictureKind === undefined ? undefined : {
    media: entry.id, displayAspectRatio: entry.displayAspectRatio ?? 1,
    ...(entry.pictureVersion === undefined ? {} : { version: entry.pictureVersion }),
    ...(entry.pictureKind === "signal" ? clock : undefined),
  };
  const audio = (entry.kind === "audio" || entry.kind === "audiovisual") && clock !== undefined ? {
    media: entry.id, ...clock, ...(entry.audioVersion === undefined ? {} : { version: entry.audioVersion }),
  } : undefined;
  return { start: exactTemporalZero(), ...(picture === undefined ? {} : { picture }), ...(audio === undefined ? {} : { audio }) };
}

export function revealTrackScrollTop(
  row: { readonly top: number; readonly bottom: number },
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  margin = 12,
): number | undefined {
  const visibleTop = scrollTop + rulerHeight;
  const visibleBottom = scrollTop + clientHeight;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  if (row.top < visibleTop) {
    return Math.max(0, Math.min(maxScrollTop, row.top - rulerHeight - margin));
  }
  if (row.bottom > visibleBottom) {
    return Math.max(0, Math.min(maxScrollTop, row.bottom - clientHeight + margin));
  }
  return undefined;
}

export function scrollTrackIntoView(
  scroller: HTMLElement,
  trackId: string,
  layout: { readonly trackById: ReadonlyMap<string, { readonly top: number; readonly bottom: number }> } | undefined,
): void {
  const row = layout?.trackById.get(trackId);
  if (row === undefined) return;
  const currentTop = readVerticalScrollTop(scroller);
  const maxScrollTop = readVerticalMaxScrollTop(scroller);
  const nextTop = revealTrackScrollTop(row, currentTop, scroller.clientHeight, scroller.clientHeight + maxScrollTop);
  if (nextTop === undefined || Math.abs(nextTop - currentTop) < 1) return;
  writeVerticalScrollTop(scroller, nextTop, false);
}

export function transitionCuts(scene: NleTimelineScene): TransitionCut[] {
  const editable = new Map(scene.tracks.filter(track => !track.locked)
    .flatMap(track => track.items.map(item => [item.id, item] as const)));
  const existing = scene.transitions.flatMap(transition => {
    const outgoing = editable.get(transition.outgoing);
    const incoming = editable.get(transition.incoming);
    return !outgoing || !incoming ? [] : [{ frame: transition.startFrame, track: incoming.track,
      endFrame: transition.endFrame,
      outgoing: outgoing.id, incoming: incoming.id, transition: transition.id }];
  });
  return [...scene.transitionCuts, ...existing];
}

export function transitionCutAt(cuts: readonly TransitionCut[], at: number, track: string, radius: number) {
  const onTrack = cuts.filter(cut => cut.track === track);
  return onTrack.find(cut => cut.endFrame !== undefined && at >= cut.frame && at < cut.endFrame)
    ?? onTrack.filter(cut => cut.transition === undefined && Math.abs(cut.frame - at) <= radius)
    .sort((left, right) => Math.abs(left.frame - at) - Math.abs(right.frame - at))[0];
}
