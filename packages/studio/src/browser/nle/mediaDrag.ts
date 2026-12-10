import { acceptsNleMediaTrackRole } from "@hypit/nle";
import type { NleTimelineScene, NleTimelineSceneTrack } from "@hypit/nle/surface";
import { exactTemporalZero, identityTemporalMap } from "@hypit/temporal/algebra";
import type { NleStudioDropDestination, NleStudioMediaEntry, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";

export type TransitionCut = {
  readonly medium: "picture" | "audio";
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
  readonly position: TimelinePlacementPosition;
  readonly role: NleTimelineSceneTrack["role"];
  readonly label: string;
  readonly target?: NleStudioDropDestination;
  readonly preview?: NleStudioTimelinePreview;
  readonly shifted?: readonly string[];
  readonly snapFrame?: number;
  readonly blocked?: boolean;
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

export function acceptsTimelinePlacement(track: NleTimelineSceneTrack, kind: NleTimelineSceneTrack["kind"],
  role: NleTimelineSceneTrack["role"], media = false): boolean {
  return track.kind === kind && !track.locked && (track.role === role || media && acceptsNleMediaTrackRole(track.role));
}

export function trackHasRoom(track: NleTimelineSceneTrack, start: number, duration: number): boolean {
  return track.items.every(clip => start + duration <= clip.startFrame || start >= clip.startFrame + clip.durationFrames);
}

export function transitionCuts(scene: NleTimelineScene, medium?: "picture" | "audio"): TransitionCut[] {
  const editable = new Map(scene.tracks.filter(track => !track.locked)
    .flatMap(track => track.items.map(item => [item.id, item] as const)));
  const openCuts = scene.transitionCuts.filter(cut => medium === undefined || cut.medium === medium);
  const existing = scene.transitions.flatMap(transition => {
    if (medium !== undefined && transition.medium !== medium) return [];
    const outgoing = editable.get(transition.outgoing);
    const incoming = editable.get(transition.incoming);
    return !outgoing || !incoming ? [] : [{ medium: transition.medium, frame: transition.startFrame, track: incoming.track,
      endFrame: transition.endFrame,
      outgoing: outgoing.id, incoming: incoming.id, transition: transition.id }];
  });
  return [...openCuts, ...existing];
}

export function transitionCutAt(cuts: readonly TransitionCut[], at: number, track: string, radius: number) {
  const onTrack = cuts.filter(cut => cut.track === track);
  return onTrack.find(cut => cut.endFrame !== undefined && at >= cut.frame && at < cut.endFrame)
    ?? onTrack.filter(cut => cut.transition === undefined && Math.abs(cut.frame - at) <= radius)
    .sort((left, right) => Math.abs(left.frame - at) - Math.abs(right.frame - at))[0];
}
