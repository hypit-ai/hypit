import type { NlePictureFrame, NlePicturePlacement, NlePictureTransform } from "@hypit/nle";
import type {
  NleStudioBatchObservationResult,
  NleStudioOpenProjection,
  NleStudioSingleObservationRequest,
} from "@hypit/nle/session/protocol";
import { nlePictureInspectorSections, type NleCanvasSceneLayer, type NleInspectorEditValue } from "@hypit/nle/surface";
import { useCallback, useRef, useState, type RefObject } from "react";
import { getActiveLocale } from "../shared/i18n.js";
import type {
  NleAudioMixInspectorScene,
  NleInspectorScene,
  NleSessionClient,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "./api.js";
import { canvasLayerFrame, type CanvasFrame } from "./canvas-geometry.js";

export type InspectorBatchPlan =
  | { readonly kind: "none" }
  | { readonly kind: "transition"; readonly transition: string }
  | { readonly kind: "crossfade"; readonly crossfade: string }
  | { readonly kind: "item"; readonly item: string }
  | { readonly kind: "track"; readonly track: string }
  | { readonly kind: "mix" };

export type PlannedInspectorBatch = {
  readonly plan: InspectorBatchPlan;
  readonly requests: readonly NleStudioSingleObservationRequest[];
  readonly snapshot: {
    readonly selection: readonly string[];
    readonly transition: string | undefined;
    readonly crossfade: string | undefined;
    readonly selectedTrack: string | undefined;
  };
};

export type InspectorControllerOptions = {
  readonly client: NleSessionClient;
  readonly sessionRef: RefObject<NleStudioOpenProjection | undefined>;
  readonly onFailure: (message: string) => void;
};

/**
 * Compute Tier-0 live WebGPU placement overrides when scrubbing spatial/transform numeric
 * fields in the Picture Inspector, returning `undefined` when the field requires a server draft.
 */
export function buildInspectorLivePlacementPreview(input: {
  readonly item: string;
  readonly section: string;
  readonly field: string;
  readonly value: number;
  readonly canvasLayers: readonly NleCanvasSceneLayer[] | undefined;
  readonly visibleCanvasItems: ReadonlySet<string>;
  readonly linkedLayoutTracks: ReadonlySet<string>;
  readonly pendingCanvasByItem: ReadonlyMap<string, CanvasFrame>;
}): Map<string, NlePicturePlacement> | undefined {
  const { item, section, field, value, canvasLayers, visibleCanvasItems, linkedLayoutTracks, pendingCanvasByItem } = input;
  const layer = canvasLayers?.find(candidate => candidate.id === item);
  if (layer === undefined || layer.overlayMode === "non-local" || layer.spatialAnimations !== undefined) return undefined;

  let numericValue: number | undefined;
  let frameField: "width" | "height" | "contentX" | "contentY" | undefined;
  let transformField:
    | "x" | "y" | "z" | "scaleX" | "scaleY" | "rotationX" | "rotationY" | "rotationZ"
    | "perspective" | "anchorX" | "anchorY"
    | undefined;

  if (section === nlePictureInspectorSections.frame) {
    if ((field === "width" || field === "height") && value > 0) {
      frameField = field;
      numericValue = value;
    } else if ((field === "contentX" || field === "contentY") && value >= 0 && value <= 1) {
      frameField = field;
      numericValue = value;
    }
  } else {
    if (field === "x" || field === "y" || field === "z" || field === "rotationX" || field === "rotationY" || field === "rotationZ") {
      transformField = field;
      numericValue = value;
    } else if (field === "perspective" && value > 0) {
      transformField = field;
      numericValue = value;
    } else if ((field === "scaleX" || field === "scaleY") && value > 0) {
      transformField = field;
      numericValue = value / 100;
    } else if (field === "anchorX" || field === "anchorY") {
      transformField = field;
      numericValue = value / 100;
    }
  }

  if ((frameField === undefined && transformField === undefined) || numericValue === undefined) {
    return undefined;
  }

  const placements = new Map<string, NlePicturePlacement>();
  const targets = linkedLayoutTracks.has(layer.track)
    ? (canvasLayers ?? []).filter(candidate => candidate.track === layer.track && visibleCanvasItems.has(candidate.id))
    : [layer];

  for (const target of targets) {
    if (target.frame === undefined) continue;
    const base = pendingCanvasByItem.get(target.id) ?? canvasLayerFrame(target);
    if (base === undefined) continue;
    const nextFrame: NlePictureFrame = {
      ...target.frame,
      width: frameField === "width" ? numericValue : base.width,
      height: frameField === "height" ? numericValue : base.height,
      ...(frameField === "contentX" ? { contentX: numericValue } : {}),
      ...(frameField === "contentY" ? { contentY: numericValue } : {}),
    };
    const nextTransform: NlePictureTransform = {
      ...(target.transform ?? {}),
      x: transformField === "x" ? numericValue : base.x,
      y: transformField === "y" ? numericValue : base.y,
      ...(base.z === undefined ? {} : { z: base.z }),
      ...(base.scaleX === undefined ? {} : { scaleX: base.scaleX }),
      ...(base.scaleY === undefined ? {} : { scaleY: base.scaleY }),
      ...(base.rotationX === undefined ? {} : { rotationX: base.rotationX }),
      ...(base.rotationY === undefined ? {} : { rotationY: base.rotationY }),
      ...(base.rotationZ === undefined ? {} : { rotationZ: base.rotationZ }),
      ...(base.perspective === undefined ? {} : { perspective: base.perspective }),
      ...(base.backfaceVisible === undefined ? {} : { backfaceVisible: base.backfaceVisible }),
      ...(base.mirrored === undefined ? {} : { mirrored: base.mirrored }),
      ...(base.anchorX === undefined ? {} : { anchorX: base.anchorX }),
      ...(base.anchorY === undefined ? {} : { anchorY: base.anchorY }),
      ...(transformField === "z" ? { z: numericValue } : {}),
      ...(transformField === "scaleX" ? { scaleX: numericValue } : {}),
      ...(transformField === "scaleY" ? { scaleY: numericValue } : {}),
      ...(transformField === "rotationX" ? { rotationX: numericValue } : {}),
      ...(transformField === "rotationY" ? { rotationY: numericValue } : {}),
      ...(transformField === "rotationZ" ? { rotationZ: numericValue } : {}),
      ...(transformField === "perspective" ? { perspective: numericValue } : {}),
      ...(transformField === "anchorX" ? { anchorX: numericValue } : {}),
      ...(transformField === "anchorY" ? { anchorY: numericValue } : {}),
    };
    placements.set(target.id, { frame: nextFrame, transform: nextTransform });
  }

  return placements.size > 0 ? placements : undefined;
}

export function isPictureInspectorLiveField(section: string, value: NleInspectorEditValue): value is number {
  return (section === nlePictureInspectorSections.frame || section === nlePictureInspectorSections.transform)
    && typeof value === "number" && Number.isFinite(value);
}

/**
 * Owns selection state and inspector projection reads/batch-application across all four
 * NLE inspector targets (Item, Transition, Audio Track, Audio Mix) plus tab/bus focus routing.
 */
export function useInspectorController({
  client,
  sessionRef,
  onFailure,
}: InspectorControllerOptions) {
  const [selection, setSelection] = useState<readonly string[]>([]);
  const selectionRef = useRef<readonly string[]>([]);
  const [transition, setTransition] = useState<string>();
  const transitionRef = useRef<string | undefined>(undefined);
  const [transitionInspector, setTransitionInspector] = useState<{
    readonly scene: NleTransitionInspectorScene;
    readonly revision: number;
  }>();
  const [crossfade, setCrossfade] = useState<string>();
  const crossfadeRef = useRef<string | undefined>(undefined);
  const [selectedTrack, setSelectedTrack] = useState<string>();
  const selectedTrackRef = useRef<string | undefined>(undefined);
  const [trackInspector, setTrackInspector] = useState<{
    readonly scene: NleTrackInspectorScene;
    readonly revision: number;
  }>();
  const [audioMixInspector, setAudioMixInspector] = useState<{
    readonly scene: NleAudioMixInspectorScene;
    readonly revision: number;
  }>();
  const [inspector, setInspector] = useState<{ readonly scene: NleInspectorScene; readonly revision: number }>();
  const [focusedBus, setFocusedBus] = useState<{ readonly id: string; readonly token: number }>();
  const [inspectorTabRequest, setInspectorTabRequest] = useState<{ readonly id: string; readonly target: string; readonly token: number }>();
  const [activeInspectorTab, setActiveInspectorTab] = useState<string>("timeline");
  const focusToken = useRef(0);
  const inspectorRead = useRef(0);

  const setTransitionSelection = useCallback((id: string | undefined) => {
    if (transitionRef.current !== id) setTransitionInspector(undefined);
    transitionRef.current = id;
    setTransition(id);
  }, []);

  const setCrossfadeSelection = useCallback((id: string | undefined) => {
    crossfadeRef.current = id;
    setCrossfade(id);
  }, []);

  const setTrackSelection = useCallback((id: string | undefined) => {
    if (selectedTrackRef.current !== id) setTrackInspector(undefined);
    selectedTrackRef.current = id;
    setSelectedTrack(id);
  }, []);

  const selectItems = useCallback((ids: readonly string[]) => {
    setTransitionSelection(undefined);
    setCrossfadeSelection(undefined);
    setTrackSelection(undefined);
    if (ids.length === selectionRef.current.length && ids.every((id, index) => id === selectionRef.current[index])) return;
    selectionRef.current = ids;
    setSelection(ids);
    setInspector(undefined);
  }, [setTrackSelection, setCrossfadeSelection, setTransitionSelection]);

  const requestInspectorTab = useCallback((id: string, target: string) => {
    const token = ++focusToken.current;
    setInspectorTabRequest({ id, target, token });
  }, []);

  const focusBus = useCallback((busId: string, bumpToken = true) => {
    if (bumpToken) {
      const token = ++focusToken.current;
      setFocusedBus({ id: busId, token });
      return;
    }
    setFocusedBus(current => (current?.id === busId ? current : { id: busId, token: current?.token ?? 0 }));
  }, []);

  const refreshInspector = useCallback(async (current: NleStudioOpenProjection) => {
    const read = ++inspectorRead.current;
    const requestLocale = getActiveLocale();
    const selected = selectionRef.current;
    const item = selected.length === 1 ? selected[0] : undefined;
    const activeTransition = transitionRef.current;
    let activeCrossfade = crossfadeRef.current;
    let activeTrack = selectedTrackRef.current;
    const { scene } = current.timeline;
    if (activeTransition !== undefined && !scene.transitions.some(entry => entry.id === activeTransition)) {
      setTransitionSelection(undefined);
      return;
    }
    if (activeCrossfade !== undefined && !scene.crossfades.some(entry => entry.id === activeCrossfade)) {
      setCrossfadeSelection(undefined);
      activeCrossfade = undefined;
    }
    if (item !== undefined && !scene.tracks.some(track => track.items.some(entry => entry.id === item))) {
      selectItems([]);
      return;
    }
    if (activeTrack !== undefined
      && !scene.tracks.some(track => track.id === activeTrack && track.kind !== "stack-close" && track.kind !== "space-close")) {
      setTrackSelection(undefined);
      activeTrack = undefined;
    }
    if (selected.length > 1 || activeCrossfade !== undefined) return;
    const revision = current.status.projectRevision;
    const isCurrent = () => inspectorRead.current === read && getActiveLocale() === requestLocale
      && selectionRef.current === selected && transitionRef.current === activeTransition
      && crossfadeRef.current === activeCrossfade
      && selectedTrackRef.current === activeTrack
      && sessionRef.current?.status.projectRevision === revision
      && sessionRef.current.timeline.scene.composition === scene.composition;
    try {
      if (activeTransition !== undefined) {
        const next = await client.readTransitionInspector(activeTransition);
        if (isCurrent()) setTransitionInspector({ scene: next, revision });
      } else if (item !== undefined) {
        const next = await client.readInspector(item);
        if (isCurrent()) setInspector({ scene: next, revision });
      } else if (activeTrack !== undefined) {
        const next = await client.readTrackInspector(activeTrack);
        if (isCurrent()) setTrackInspector({ scene: next, revision });
      } else {
        const next = await client.readAudioMixInspector();
        if (isCurrent()) setAudioMixInspector({ scene: next, revision });
      }
    } catch (error) {
      if (isCurrent()) onFailure(error instanceof Error ? error.message : String(error));
    }
  }, [client, onFailure, selectItems, sessionRef, setTrackSelection, setCrossfadeSelection, setTransitionSelection]);

  const planInspectorBatch = useCallback((nextItem?: string): PlannedInspectorBatch => {
    const snapshot = {
      selection: selectionRef.current,
      transition: transitionRef.current,
      crossfade: crossfadeRef.current,
      selectedTrack: selectedTrackRef.current,
    };
    if (nextItem !== undefined) {
      return {
        plan: { kind: "item", item: nextItem },
        requests: [{ kind: "inspector", item: nextItem }],
        snapshot,
      };
    }
    if (snapshot.transition !== undefined) {
      return {
        plan: { kind: "transition", transition: snapshot.transition },
        requests: [{ kind: "transition-inspector", transition: snapshot.transition }],
        snapshot,
      };
    }
    if (snapshot.crossfade !== undefined) {
      return {
        plan: { kind: "crossfade", crossfade: snapshot.crossfade },
        requests: [],
        snapshot,
      };
    }
    if (snapshot.selection.length > 1) {
      return { plan: { kind: "none" }, requests: [], snapshot };
    }
    if (snapshot.selection.length === 1) {
      const item = snapshot.selection[0]!;
      return {
        plan: { kind: "item", item },
        requests: [{ kind: "inspector", item }],
        snapshot,
      };
    }
    if (snapshot.selectedTrack !== undefined) {
      return {
        plan: { kind: "track", track: snapshot.selectedTrack },
        requests: [{ kind: "track-inspector", track: snapshot.selectedTrack }],
        snapshot,
      };
    }
    return {
      plan: { kind: "mix" },
      requests: [{ kind: "audio-mix-inspector" }],
      snapshot,
    };
  }, []);

  const applyInspectorBatch = useCallback((
    next: NleStudioOpenProjection,
    batch: PlannedInspectorBatch,
    results: readonly NleStudioBatchObservationResult[],
    requestLocale: string,
    explicitItem: string | undefined,
  ): Promise<void> | undefined => {
    if (requestLocale !== getActiveLocale()) return refreshInspector(next);
    if (explicitItem === undefined && (
      selectionRef.current !== batch.snapshot.selection
      || transitionRef.current !== batch.snapshot.transition
      || crossfadeRef.current !== batch.snapshot.crossfade
      || selectedTrackRef.current !== batch.snapshot.selectedTrack
    )) {
      return refreshInspector(next);
    }
    const { scene } = next.timeline;
    const revision = next.status.projectRevision;
    inspectorRead.current += 1;
    const { plan } = batch;
    switch (plan.kind) {
      case "none":
        return undefined;
      case "crossfade": {
        if (!scene.crossfades.some(entry => entry.id === plan.crossfade)) {
          setCrossfadeSelection(undefined);
          return refreshInspector(next);
        }
        return undefined;
      }
      case "transition": {
        if (!scene.transitions.some(entry => entry.id === plan.transition)) {
          setTransitionSelection(undefined);
          return refreshInspector(next);
        }
        const entry = results[0];
        if (entry?.ok && entry.observation.kind === "transition-inspector") {
          setTransitionInspector({ scene: entry.observation.value, revision });
          return undefined;
        }
        onFailure(entry !== undefined && !entry.ok ? entry.error : "NLE Studio returned an unexpected Transition Inspector observation.");
        return undefined;
      }
      case "item": {
        if (!scene.tracks.some(track => track.items.some(entry => entry.id === plan.item))) {
          selectItems([]);
          return refreshInspector(next);
        }
        const sceneResult = results[0];
        if (sceneResult?.ok && sceneResult.observation.kind === "inspector") {
          setInspector({ scene: sceneResult.observation.value, revision });
          return undefined;
        }
        const error = sceneResult !== undefined && !sceneResult.ok ? sceneResult.error
          : "NLE Studio returned an unexpected Inspector observation.";
        onFailure(error);
        return undefined;
      }
      case "track": {
        if (!scene.tracks.some(track => track.id === plan.track && track.kind !== "stack-close" && track.kind !== "space-close")) {
          setTrackSelection(undefined);
          return refreshInspector(next);
        }
        const entry = results[0];
        if (entry?.ok && entry.observation.kind === "track-inspector") {
          setTrackInspector({ scene: entry.observation.value, revision });
          return undefined;
        }
        onFailure(entry !== undefined && !entry.ok ? entry.error : "NLE Studio returned an unexpected Track Inspector observation.");
        return undefined;
      }
      case "mix": {
        const entry = results[0];
        if (entry?.ok && entry.observation.kind === "audio-mix-inspector") {
          setAudioMixInspector({ scene: entry.observation.value, revision });
          return undefined;
        }
        onFailure(entry !== undefined && !entry.ok ? entry.error : "NLE Studio returned an unexpected Audio Mix Inspector observation.");
        return undefined;
      }
    }
  }, [onFailure, refreshInspector, selectItems, setTrackSelection, setCrossfadeSelection, setTransitionSelection]);

  return {
    selection,
    selectionRef,
    transition,
    transitionRef,
    transitionInspector,
    crossfade,
    crossfadeRef,
    selectedTrack,
    selectedTrackRef,
    trackInspector,
    audioMixInspector,
    inspector,
    focusedBus,
    inspectorTabRequest,
    activeInspectorTab,
    setActiveInspectorTab,
    setTransitionSelection,
    setCrossfadeSelection,
    setTrackSelection,
    selectItems,
    requestInspectorTab,
    focusBus,
    refreshInspector,
    planInspectorBatch,
    applyInspectorBatch,
  };
}
