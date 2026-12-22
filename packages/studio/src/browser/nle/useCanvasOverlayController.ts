import { transformNlePicturePose, type NlePictureFrame, type NlePicturePlacement, type NlePictureTransform } from "@hypit/nle";
import type { NleStudioOpenProjection, NleStudioOperationReceipt, NleStudioPreviewProjection } from "@hypit/nle/session/protocol";
import { nlePictureInspectorSections, type NleCanvasSceneLayer, type NleEditingSurfaceCommand, type NleInspectorEditValue } from "@hypit/nle/surface";
import type { TimelineIndex } from "@hypit/nle/timeline";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { canvasLayerFrame, type CanvasDraft, type CanvasFrame } from "./canvas-geometry.js";
import type { NleDraftClient } from "./draft-client.js";
import { nleT } from "./i18n.js";
import { buildInspectorLivePlacementPreview, isPictureInspectorLiveField } from "./useInspectorController.js";

export type CanvasInputPlacement = {
  readonly items: readonly string[];
  readonly frame: NlePictureFrame;
  readonly transform?: NlePictureTransform;
};

type CanvasSubmission = {
  readonly interactive: boolean;
  readonly placements: readonly CanvasInputPlacement[];
  readonly composition: string;
  readonly editVersion: number;
  readonly contentRevision?: number;
};

function canvasPlacements(
  layers: readonly NleCanvasSceneLayer[],
  draft: CanvasDraft,
  pending: ReadonlyMap<string, CanvasFrame>,
): readonly CanvasInputPlacement[] {
  const layer = layers.find(entry => entry.id === draft.id);
  if (layer?.frame === undefined) return [];
  const base = pending.get(layer.id) ?? canvasLayerFrame(layer);
  if (base === undefined) return [];
  const pose = transformNlePicturePose(base, { from: draft.from, to: draft.frame, anchor: draft.anchor });
  return [{
    items: [layer.id],
    frame: { ...layer.frame, width: pose.width, height: pose.height },
    transform: {
      ...(layer.transform ?? {}),
      x: pose.x,
      y: pose.y,
      rotationZ: pose.rotationZ,
      mirrored: pose.mirrored,
    },
  }];
}

export type CanvasOverlayControllerOptions = {
  readonly session: NleStudioOpenProjection | undefined;
  readonly sessionRef: RefObject<NleStudioOpenProjection | undefined>;
  readonly timelineIndex: TimelineIndex | undefined;
  readonly selection: readonly string[];
  readonly transition: string | undefined;
  readonly crossfade: string | undefined;
  readonly selectedTrack: string | undefined;
  readonly editVersion: number;
  readonly externalEditRef: RefObject<number>;
  readonly inActiveProgramme: boolean;
  readonly previewFrame: number;
  readonly visibleContentRevision: number;
  readonly busyRef: RefObject<boolean>;
  readonly drafts: NleDraftClient;
  readonly previewPlacements: (placements: ReadonlyMap<string, NlePicturePlacement>) => boolean;
  readonly previewOpacity: (item: string, opacity: number) => boolean;
  readonly sendCommand: (command: NleEditingSurfaceCommand) => Promise<{
    readonly receipt: NleStudioOperationReceipt;
    readonly preview?: NleStudioPreviewProjection;
  }>;
  readonly perform: (
    operation: () => Promise<void>,
    options?: { readonly gesture?: "timeline" | "canvas" | "inspector"; readonly afterGestures?: boolean },
  ) => Promise<void>;
  readonly acceptReceipt: (
    receipt: NleStudioOperationReceipt,
    item?: string,
    options?: { readonly preview?: NleStudioPreviewProjection; readonly waitForInspector?: boolean; readonly recordHistory?: boolean },
  ) => Promise<NleStudioOpenProjection | undefined>;
  readonly onFailure: (message: string | undefined) => void;
};

/**
 * Coordinates interactive 2D/2.5D canvas gestures, pending pose submissions,
 * and Tier-0 WebGPU live overrides for both CanvasControls drags and Picture Inspector sliders.
 */
export function useCanvasOverlayController({
  session,
  sessionRef,
  timelineIndex,
  selection,
  transition,
  crossfade,
  selectedTrack,
  editVersion,
  externalEditRef,
  inActiveProgramme,
  previewFrame,
  visibleContentRevision,
  busyRef,
  drafts,
  previewPlacements,
  previewOpacity,
  sendCommand,
  perform,
  acceptReceipt,
  onFailure,
}: CanvasOverlayControllerOptions) {
  const [canvasDragging, setCanvasDragging] = useState(false);
  const [canvasSubmissions, setCanvasSubmissions] = useState<ReadonlyMap<CanvasDraft, CanvasSubmission>>(() => new Map());

  const composition = session?.canvas.composition;
  const canvasLayers = session?.canvas.layers;

  const activeItems = useMemo(
    () => (inActiveProgramme && timelineIndex ? timelineIndex.activeAt(previewFrame) : new Set<string>()),
    [inActiveProgramme, previewFrame, timelineIndex],
  );
  const visibleCanvasItems = useMemo(
    () => new Set(canvasLayers?.filter(layer => layer.enabled && layer.trackEnabled && activeItems.has(layer.id)).map(layer => layer.id)),
    [canvasLayers, activeItems],
  );

  const visibleContentRevisionRef = useRef(visibleContentRevision);
  visibleContentRevisionRef.current = visibleContentRevision;

  const pendingCanvas = useMemo(() => {
    const byItem = new Map<string, CanvasFrame>();
    const live = new Map<string, NlePicturePlacement>();
    for (const { placements: submitted, composition: owner, editVersion: version, contentRevision, interactive } of canvasSubmissions.values()) {
      if (owner !== composition || version !== editVersion || (contentRevision !== undefined && contentRevision <= visibleContentRevision)) continue;
      for (const place of submitted) {
        const pose = canvasLayerFrame(place)!;
        const placementValue: NlePicturePlacement = {
          frame: place.frame,
          ...(place.transform === undefined ? {} : { transform: place.transform }),
        };
        for (const item of place.items) {
          byItem.set(item, pose);
          if (interactive && visibleCanvasItems.has(item)) live.set(item, placementValue);
          else live.delete(item);
        }
      }
    }
    return { byItem, live };
  }, [canvasSubmissions, composition, editVersion, visibleContentRevision, visibleCanvasItems]);

  const draftScope = JSON.stringify([composition, selection, transition, crossfade, selectedTrack, editVersion]);
  const canvasGesture = useRef<readonly CanvasInputPlacement[] | "draft" | undefined>(undefined);
  const inspectorLiveOverride = useRef<{ active: boolean; settleContentRevision?: number }>({ active: false });

  const showCanvasPlacements = useCallback((placements?: readonly CanvasInputPlacement[]) => {
    const next = new Map(pendingCanvas.live);
    for (const placement of placements ?? []) {
      const value: NlePicturePlacement = {
        frame: placement.frame,
        ...(placement.transform === undefined ? {} : { transform: placement.transform }),
      };
      for (const item of placement.items) if (visibleCanvasItems.has(item)) next.set(item, value);
    }
    return previewPlacements(next);
  }, [previewPlacements, pendingCanvas, visibleCanvasItems]);

  useEffect(() => () => drafts.cancel(), [drafts]);

  useEffect(() => {
    drafts.cancel();
    if (inspectorLiveOverride.current.active) {
      inspectorLiveOverride.current = { active: false };
      showCanvasPlacements();
    }
  }, [drafts, draftScope, showCanvasPlacements]);

  useLayoutEffect(() => {
    if (inspectorLiveOverride.current.active) {
      if (inspectorLiveOverride.current.settleContentRevision !== undefined
        && visibleContentRevision >= inspectorLiveOverride.current.settleContentRevision) {
        inspectorLiveOverride.current = { active: false };
      } else {
        return;
      }
    }
    if (canvasGesture.current !== "draft") showCanvasPlacements(canvasGesture.current);
  }, [showCanvasPlacements, visibleContentRevision]);

  useEffect(() => {
    setCanvasSubmissions(current => {
      const next = new Map(current);
      for (const [draft, entry] of next) {
        if (entry.composition !== composition || entry.editVersion !== editVersion
          || (entry.contentRevision !== undefined && entry.contentRevision <= visibleContentRevision)) next.delete(draft);
      }
      return next.size === current.size ? current : next;
    });
  }, [composition, editVersion, visibleContentRevision]);

  const drawCanvasDraft = (draft: CanvasDraft | undefined) => {
    if (draft === undefined) {
      canvasGesture.current = undefined;
      drafts.cancel();
      showCanvasPlacements();
      return;
    }
    if (canvasGesture.current !== "draft" && canvasLayers && draft.frame.width >= 0 && draft.frame.height >= 0) {
      const placements = canvasPlacements(canvasLayers, draft, pendingCanvas.byItem);
      if (placements.length && visibleCanvasItems.has(draft.id) && showCanvasPlacements(placements)) {
        canvasGesture.current = placements;
        return;
      }
      previewPlacements(new Map());
    }
    canvasGesture.current = "draft";
    if (draft.frame.width > 0 && draft.frame.height > 0) {
      drafts.preview({
        kind: "spatial.edit",
        item: draft.id,
        edit: { kind: "pose.transform", from: draft.from, to: draft.frame, anchor: draft.anchor },
      });
    }
  };

  const commitCanvasDraft = (draft: CanvasDraft) => {
    if (session === undefined) return;
    const placements = canvasPlacements(session.canvas.layers, draft, pendingCanvas.byItem);
    if (placements.length === 0) { drawCanvasDraft(undefined); return; }
    if (busyRef.current) {
      onFailure(nleT("studio.busyEditing"));
      drawCanvasDraft(undefined);
      return;
    }
    const interactive = canvasGesture.current !== "draft" && showCanvasPlacements(placements);
    canvasGesture.current = undefined;
    const submission: CanvasSubmission = {
      interactive,
      placements,
      composition: session.timeline.scene.composition,
      editVersion,
    };
    const finish = (contentRevision?: number) => setCanvasSubmissions(current => {
      if (!current.has(draft) && contentRevision !== undefined) return current;
      const next = new Map(current);
      if (contentRevision === undefined) next.delete(draft);
      else next.set(draft, { ...submission, contentRevision });
      return next;
    });
    setCanvasSubmissions(current => new Map(current).set(draft, submission));
    void perform(async () => {
      try {
        const current = sessionRef.current;
        if (current === undefined || current.canvas.composition !== submission.composition
          || externalEditRef.current !== editVersion) throw new Error(nleT("studio.canvasChangedDuringDrag"));
        const { receipt, preview } = await sendCommand({
          kind: "spatial.edit",
          expectedRevision: current.status.revision,
          item: draft.id,
          edit: { kind: "pose.transform", from: draft.from, to: draft.frame, anchor: draft.anchor },
        });
        const next = await acceptReceipt(receipt, undefined, preview === undefined ? {} : { preview });
        const settled = next?.preview.state === "available" ? next.preview.programme?.contentRevision : undefined;
        finish(receipt.projectChanged ? settled : undefined);
      } catch (error) {
        finish();
        throw error;
      }
    }, { gesture: "canvas" });
  };

  const inspectorEdit = (section: string, field: string, value: NleInspectorEditValue) => {
    if (sessionRef.current === undefined || selection[0] === undefined) return;
    const item = selection[0]!;
    const heldLive = inspectorLiveOverride.current.active;
    return perform(async () => {
      try {
        const current = sessionRef.current;
        if (current === undefined) return;
        const { receipt, preview } = await sendCommand({
          kind: "inspector.edit",
          expectedRevision: current.status.revision,
          item,
          section,
          field,
          value,
        });
        if (heldLive) {
          if (receipt.projectChanged) {
            const immediate = preview?.state === "available" ? preview.programme?.contentRevision : undefined;
            inspectorLiveOverride.current = {
              active: true,
              ...(immediate === undefined ? {} : { settleContentRevision: immediate }),
            };
          } else {
            inspectorLiveOverride.current = { active: false };
            showCanvasPlacements();
          }
        }
        const next = await acceptReceipt(receipt, undefined, {
          ...(preview === undefined ? {} : { preview }),
          waitForInspector: true,
        });
        if (heldLive && receipt.projectChanged && inspectorLiveOverride.current.active) {
          const settled = next?.preview.state === "available" ? next.preview.programme?.contentRevision : undefined;
          if (settled === undefined || visibleContentRevisionRef.current >= settled) {
            inspectorLiveOverride.current = { active: false };
            showCanvasPlacements();
          } else {
            inspectorLiveOverride.current = { active: true, settleContentRevision: settled };
          }
        }
      } catch (error) {
        if (heldLive) {
          inspectorLiveOverride.current = { active: false };
          showCanvasPlacements();
        }
        throw error;
      }
    });
  };

  const previewInspector = (section: string, field: string, value: NleInspectorEditValue | undefined) => {
    if (value === undefined) {
      drafts.cancel();
      if (inspectorLiveOverride.current.active) {
        inspectorLiveOverride.current = { active: false };
        showCanvasPlacements();
      }
      return;
    }
    if (transition !== undefined) {
      drafts.preview({ kind: "transition-inspector.edit", transition, section, field, value });
      return;
    }
    const item = selection[0];
    if (item === undefined) return;
    if (isPictureInspectorLiveField(section, value) && visibleCanvasItems.has(item)) {
      if (section === nlePictureInspectorSections.transform && field === "opacity" && value >= 0 && value <= 100) {
        if (previewOpacity(item, value / 100)) {
          inspectorLiveOverride.current = { active: true };
          drafts.cancel();
          return;
        }
      } else {
        const placements = buildInspectorLivePlacementPreview({
          item,
          section,
          field,
          value,
          canvasLayers,
          pendingCanvasByItem: pendingCanvas.byItem,
        });
        if (placements !== undefined && previewPlacements(placements)) {
          inspectorLiveOverride.current = { active: true };
          drafts.cancel();
          return;
        }
      }
    }
    if (inspectorLiveOverride.current.active) {
      inspectorLiveOverride.current = { active: false };
      showCanvasPlacements();
    }
    drafts.preview({ kind: "inspector.edit", item, section, field, value });
  };

  return {
    canvasDragging,
    setCanvasDragging,
    activeItems,
    pendingCanvas,
    drawCanvasDraft,
    commitCanvasDraft,
    inspectorEdit,
    previewInspector,
  };
}
