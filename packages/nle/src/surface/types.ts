import type { NleSpatialEdit } from "../spatial-authoring.js";
import type { NleCommand, NleTransaction } from "../transaction.js";
import type { NleServiceSnapshot } from "../service.js";
import type {
  NleAudioMixInspectorScene,
  NleCanvasScene,
  NleInspectorColorWheelEdit,
  NleInspectorCurveEdit,
  NleInspectorListEdit,
  NleInspectorScene,
  NleInspectorEditValue,
  NleInspectorValue,
  NleSpatialItemCapabilities,
  NleTimelineItemCapabilities,
  NleTimelineItemObservation,
  NleTimelineScene,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "./projection-types.js";

/** Caller-owned state for one editing interaction. Track IDs are unique within the Project. */
export type NleEditingContext = {
  readonly activeComposition: string;
  readonly lockedTracks: ReadonlySet<string>;
};

export type NleEditingSurfaceStatus = {
  readonly projectRevision: number;
  readonly projectDirty: boolean;
  readonly projectHistory: { readonly canUndo: boolean; readonly canRedo: boolean };
};

export type NleEditingSurfaceOpen = {
  readonly status: NleEditingSurfaceStatus;
  readonly project: NleServiceSnapshot;
  readonly timelineCapabilities: readonly NleTimelineItemCapabilities[];
  readonly spatialCapabilities: readonly NleSpatialItemCapabilities[];
  readonly timeline: NleTimelineScene;
  readonly canvas: NleCanvasScene;
};

export type NleEditingSurfaceObservationRequest =
  | { readonly kind: "status" }
  | { readonly kind: "open"; readonly observations?: readonly NleTimelineItemObservation[] }
  | { readonly kind: "timeline"; readonly observations?: readonly NleTimelineItemObservation[] }
  | { readonly kind: "canvas"; readonly observations?: readonly NleTimelineItemObservation[] }
  | { readonly kind: "transition-inspector"; readonly transition: string }
  | { readonly kind: "track-inspector"; readonly track: string }
  | { readonly kind: "audio-mix-inspector" }
  | {
      readonly kind: "inspector";
      readonly item: string;
      readonly observations?: readonly NleTimelineItemObservation[];
    };

export type NleEditingSurfaceObservation =
  | { readonly kind: "status"; readonly value: NleEditingSurfaceStatus }
  | { readonly kind: "open"; readonly value: NleEditingSurfaceOpen }
  | { readonly kind: "timeline"; readonly value: NleTimelineScene }
  | { readonly kind: "canvas"; readonly value: NleCanvasScene }
  | { readonly kind: "transition-inspector"; readonly value: NleTransitionInspectorScene }
  | { readonly kind: "track-inspector"; readonly value: NleTrackInspectorScene }
  | { readonly kind: "audio-mix-inspector"; readonly value: NleAudioMixInspectorScene }
  | { readonly kind: "inspector"; readonly value: NleInspectorScene };

export type NleInspectorTarget =
  | { readonly kind: "item"; readonly item: string }
  | { readonly kind: "transition"; readonly transition: string }
  | { readonly kind: "track"; readonly track: string; readonly process: string }
  | { readonly kind: "bus"; readonly bus: string; readonly process: string };

type ProjectRevision = {
  readonly expectedProjectRevision: number;
};

export type NleEditingSurfaceCommand =
  | (ProjectRevision & {
      readonly kind: "project.transact";
      readonly commands: readonly NleCommand[];
    })
  | (ProjectRevision & {
      readonly kind: "inspector.edit";
      readonly item: string;
      readonly section: string;
      readonly field: string;
      readonly value: NleInspectorEditValue;
    })
  | (ProjectRevision & {
      readonly kind: "inspector.invoke";
      readonly target: NleInspectorTarget;
      readonly section: string;
      readonly collection: string;
      readonly row: string | null;
      readonly action: string;
    })
  | (ProjectRevision & {
      readonly kind: "inspector.list";
      readonly target: NleInspectorTarget;
      readonly section: string;
      readonly collection: string;
      readonly edit: NleInspectorListEdit;
    })
  | (ProjectRevision & {
      readonly kind: "inspector.curve";
      readonly target: NleInspectorTarget;
      readonly section: string;
      readonly curve: string;
      readonly edit: NleInspectorCurveEdit;
    })
  | (ProjectRevision & {
      readonly kind: "inspector.wheel";
      readonly target: NleInspectorTarget;
      readonly section: string;
      readonly edit: NleInspectorColorWheelEdit;
    })
  | (ProjectRevision & {
      readonly kind: "transition-inspector.edit";
      readonly transition: string;
      readonly section: string;
      readonly field: string;
      readonly value: NleInspectorEditValue;
    })
  | (ProjectRevision & {
      readonly kind: "track-inspector.edit";
      readonly track: string;
      readonly process: string;
      readonly section: string;
      readonly field: string;
      readonly value: NleInspectorEditValue;
    })
  | (ProjectRevision & {
      readonly kind: "audio-mix-inspector.edit";
      readonly bus: string;
      readonly process: string;
      readonly section: string;
      readonly field: string;
      readonly value: NleInspectorEditValue;
    })
  | (ProjectRevision & {
      readonly kind: "spatial.edit";
      readonly item: string;
      readonly edit: NleSpatialEdit;
    })
  | (ProjectRevision & { readonly kind: "project.undo" })
  | (ProjectRevision & { readonly kind: "project.redo" });

export type NleEditingSurfaceInvalidation =
  | "timeline"
  | "canvas"
  | "inspector"
  | "programme";

export type NleEditingSurfaceReceipt = {
  readonly status: NleEditingSurfaceStatus;
  readonly projectChanged: boolean;
  readonly invalidated: readonly NleEditingSurfaceInvalidation[];
};

export type NleEditingSurfaceChange = {
  readonly kind: string;
  readonly status: NleEditingSurfaceStatus;
};

export type NleEditingSurfaceListener = (change: NleEditingSurfaceChange) => void;

/** Convenience type for callers that already own a pure Project transaction. */
export type NleEditingSurfaceProjectTransaction = NleTransaction;
