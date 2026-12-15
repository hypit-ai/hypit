import type { ProjectMediaAssetChange, ProjectMediaLibraryChange } from "@hypit/media/asset/service";
import { defaultNleAudioBusId, type NleProcessScope, type NleTimelineAppearance } from "@hypit/nle";
import type {
  NleStudioInvalidation,
  NleStudioMediaDrop,
  NleStudioMediaDropPreview,
  NleStudioMediaEntry,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
} from "@hypit/nle/session/protocol";
import { mediaFileLabel } from "@hypit/nle/session/shared";
import type { NleTimelineSceneTrack } from "@hypit/nle/surface";
import {
  createTimelineIndex,
  layoutTracks,
  matchesTimelinePlacementTrack,
  revalidateTimelineDropDestination,
  trackHasRoom,
  type TimelineIndex,
} from "@hypit/nle/timeline";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { subscribeApplicationEvents } from "../api.js";
import {
  ensureGlobalLibraryPackage,
  prepareGlobalLibraryCard,
  readGlobalLibrary,
  type NleAudioMixInspectorScene,
  type NleSessionClient,
  type StudioGlobalLibraryAssetCard,
  type StudioGlobalLibraryPackageCard,
  type StudioGlobalLibraryProjection,
} from "./api.js";
import {
  cardToActivation,
  catalogDragId,
  findAdoptedLibraryAsset,
  isEdgeTimedProcessBlockedForStack,
  resolveCardAdoptedAssets,
  stockAssetDragId,
  stockAssetDragPrefix,
  type StudioCatalogActivation,
} from "./catalogDrag.js";
import { nleT } from "./i18n.js";
import { mediaDragSource, type MediaDrop, type TimelinePlacementDraft } from "./mediaDrag.js";
import type { TimelineInteraction } from "./timeline-interaction.js";
import { useAssetDrag } from "./useAssetDrag.js";

export type MediaPlacementAt = Omit<Extract<NleStudioOperation, { kind: "media.place-on-new-tracks" }>, "kind" | "media">;

function mediaDropScope(drop: NleStudioMediaDrop, mediaGeneration: number): string {
  return JSON.stringify([drop.composition, drop.expectedProjectRevision, mediaGeneration, drop.media, drop.target]);
}

function cardNeedsAssetPreparation(assets: Readonly<Record<string, string>> | undefined): boolean {
  return assets !== undefined && Object.values(assets).some(ref => !ref.startsWith("assets/"));
}

export type CatalogAndMediaActionsOptions = {
  readonly client: NleSessionClient;
  readonly locale: string;
  readonly session: NleStudioOpenProjection | undefined;
  readonly sessionRef: RefObject<NleStudioOpenProjection | undefined>;
  readonly timelineIndex: TimelineIndex | undefined;
  readonly timelineInteraction: TimelineInteraction;
  readonly frame: number;
  readonly frameRef: RefObject<number>;
  readonly playheadTimeRef: RefObject<ExactTemporalValue>;
  readonly editTime: (position: number) => ExactTemporalValue;
  readonly busy: boolean;
  readonly busyRef: RefObject<boolean>;
  readonly selection: readonly string[];
  readonly activeTransition: string | undefined;
  readonly activeCrossfade: string | undefined;
  readonly selectedTrack: string | undefined;
  readonly activeInspectorTab: string;
  readonly focusedBus: { readonly id: string; readonly revealToken?: number } | undefined;
  readonly audioMixInspector: { readonly scene: NleAudioMixInspectorScene; readonly revision: number } | undefined;
  readonly perform: (
    operation: () => Promise<void>,
    options?: { readonly gesture?: "timeline" | "canvas" | "inspector"; readonly afterGestures?: boolean },
  ) => Promise<void>;
  readonly enqueue: (operation: () => Promise<void>) => Promise<void>;
  readonly storeSession: (next: NleStudioOpenProjection) => void;
  readonly acceptReceipt: (
    receipt: NleStudioOperationReceipt,
    item?: string,
    options?: { readonly waitForInspector?: boolean; readonly recordHistory?: boolean },
  ) => Promise<void>;
  readonly currentGestureTimeline: () => NleStudioOpenProjection;
  readonly place: (
    operation: NleStudioOperation,
    afterGestures?: boolean,
    run?: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => Promise<void>;
  readonly showProgramme: () => void;
  readonly clearRemovedSource: (path: string) => void;
  readonly selectItems: (ids: readonly string[]) => void;
  readonly setTrackSelection: (trackId: string | undefined) => void;
  readonly focusBus: (busId: string, bumpToken?: boolean) => void;
  readonly requestInspectorTab: (id: string, target: string) => void;
  readonly onFailure: (message: string | undefined) => void;
};

/**
 * Owns Global Library catalog sync, asset/preset drag-and-drop preview preflight,
 * media import/library mutations, Card Entry Protocol adoption, and unidirectional
 * component/process/adjust/transition materialization into the active composition.
 */
export function useCatalogAndMediaActions({
  client,
  locale,
  session,
  sessionRef,
  timelineIndex,
  timelineInteraction,
  frame,
  frameRef,
  playheadTimeRef,
  editTime,
  busy,
  busyRef,
  selection,
  activeTransition,
  activeCrossfade,
  selectedTrack,
  activeInspectorTab,
  focusedBus,
  audioMixInspector,
  perform,
  enqueue,
  storeSession,
  acceptReceipt,
  currentGestureTimeline,
  place,
  showProgramme,
  clearRemovedSource,
  selectItems,
  setTrackSelection,
  focusBus,
  requestInspectorTab,
  onFailure,
}: CatalogAndMediaActionsOptions) {
  const [globalLibrary, setGlobalLibrary] = useState<StudioGlobalLibraryProjection>();
  const [ensuringKey, setEnsuringKey] = useState<string>();
  const [fileDragOverTimeline, setFileDragOverTimeline] = useState(false);
  const [filePlacement, setFilePlacement] = useState<MediaPlacementAt>();
  const [pendingMediaDrop, setPendingMediaDrop] = useState<{ composition: string; draft: TimelinePlacementDraft; item?: string }>();
  const [resolvedMediaDrop, setResolvedMediaDrop] = useState<{
    key: string; scope: string; preview: NleStudioMediaDropPreview | undefined;
  }>();

  const dropAssetRef = useRef<(drop: MediaDrop) => void>(() => {});
  const moveDraggedMediaRef = useRef<(asset: string, folder: string | null) => void>(() => {});
  const waitingMediaDrop = useRef<{ key: string; scope: string } | undefined>(undefined);
  const readingMediaDrop = useRef(false);

  const refreshGlobalLibrary = useCallback(async () => {
    const next = await readGlobalLibrary();
    if (next !== undefined) setGlobalLibrary(next);
  }, []);

  useEffect(() => {
    let active = true;
    void readGlobalLibrary().then(result => {
      if (active && result !== undefined) setGlobalLibrary(result);
    });
    const unsubscribe = subscribeApplicationEvents(() => {
      if (active) void refreshGlobalLibrary();
    }, { kinds: new Set(["library.changed", "settings.changed"]) });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [refreshGlobalLibrary]);

  const assetDrag = useAssetDrag(
    timelineIndex,
    timelineInteraction,
    frame,
    playheadTimeRef.current,
    busy,
    drop => dropAssetRef.current(drop),
    (asset, folder) => moveDraggedMediaRef.current(asset, folder),
  );

  const mediaDrag = assetDrag.drag?.kind === "media" ? assetDrag.drag : undefined;
  const candidate = mediaDrag?.drop;
  const skipMediaDropPreflight = mediaDrag !== undefined
    && (mediaDrag.entry.kind === "lut" || mediaDrag.entry.id.startsWith(stockAssetDragPrefix));
  const mediaDropRequest: NleStudioMediaDrop | undefined = session === undefined || candidate?.target === undefined || skipMediaDropPreflight
    ? undefined
    : {
        kind: "media.drop",
        composition: session.timeline.scene.composition,
        expectedProjectRevision: session.status.projectRevision,
        media: candidate.id,
        at: candidate.at ?? editTime(candidate.frame),
        target: candidate.target,
      };
  const mediaKey = mediaDropRequest === undefined ? undefined : JSON.stringify(mediaDropRequest);
  const mediaScope = session === undefined || mediaDropRequest === undefined
    ? undefined
    : mediaDropScope(mediaDropRequest, session.media.generation);

  useEffect(() => {
    waitingMediaDrop.current = mediaKey === undefined || mediaScope === undefined ? undefined : { key: mediaKey, scope: mediaScope };
    if (readingMediaDrop.current || waitingMediaDrop.current === undefined) return;
    readingMediaDrop.current = true;
    void (async () => {
      try {
        // Pointer movement can outpace the Host. Only the most recent waiting position matters.
        while (waitingMediaDrop.current !== undefined) {
          const request = waitingMediaDrop.current;
          waitingMediaDrop.current = undefined;
          const preview = await client.readMediaDrop(JSON.parse(request.key)).catch(() => undefined);
          setResolvedMediaDrop({ ...request, preview });
        }
      } finally {
        readingMediaDrop.current = false;
      }
    })();
  }, [client, mediaKey, mediaScope]);

  const exactPlacement = mediaKey !== undefined && resolvedMediaDrop?.key === mediaKey && resolvedMediaDrop.scope === mediaScope
    ? resolvedMediaDrop : undefined;
  const lastPlacement = mediaScope !== undefined && resolvedMediaDrop?.scope === mediaScope ? resolvedMediaDrop.preview : undefined;
  const dragEntry = mediaDrag?.position === undefined ? undefined : mediaDrag.entry;
  const mediaPreview = useMemo(
    () => (session?.media.derivedViews && dragEntry !== undefined ? mediaDragSource(dragEntry) : undefined),
    [session?.media.derivedViews, dragEntry],
  );
  const acceptedMediaDrop = pendingMediaDrop?.item !== undefined && timelineIndex?.items.has(pendingMediaDrop.item);
  const mediaDropBlocked = mediaDrag?.position !== undefined
    && (candidate === undefined || (exactPlacement !== undefined && exactPlacement.preview === undefined));
  const catalogDrag = assetDrag.drag?.kind === "catalog" ? assetDrag.drag : undefined;
  const floatingDrag = assetDrag.drag?.position === undefined ? assetDrag.drag : undefined;

  const placementDraft: TimelinePlacementDraft | undefined = mediaDrag?.position !== undefined
    ? {
        position: mediaDrag.position,
        label: mediaFileLabel(mediaDrag.entry),
        appearance: mediaDrag.appearance,
        blocked: mediaDropBlocked,
        ...(mediaPreview === undefined ? {} : { preview: mediaPreview }),
        ...(mediaDropBlocked || candidate?.target === undefined ? {} : { target: candidate.target }),
        ...(lastPlacement === undefined ? {} : { shifted: lastPlacement.shifted }),
        ...(candidate?.snapFrame === undefined || mediaDropBlocked ? {} : { snapFrame: candidate.snapFrame }),
      }
    : catalogDrag?.position !== undefined
      ? {
          position: catalogDrag.position,
          label: catalogDrag.entry.title,
          appearance: catalogDrag.appearance,
          blocked: catalogDrag.drop === undefined,
          ...(catalogDrag.drop?.target === undefined ? {} : { target: catalogDrag.drop.target }),
          ...(catalogDrag.drop?.snapFrame === undefined ? {} : { snapFrame: catalogDrag.drop.snapFrame }),
        }
      : pendingMediaDrop?.composition === session?.timeline.scene.composition && !acceptedMediaDrop
        ? pendingMediaDrop?.draft
        : undefined;

  const mediaByPath = useMemo(
    () => new Map(session?.media.entries.map(entry => [entry.id, entry] as const)),
    [session?.media.entries],
  );

  const catalogOperationContext = () => {
    const current = sessionRef.current ?? session;
    if (current === undefined) throw new Error("NLE Studio session is not open.");
    return {
      composition: current.timeline.scene.composition,
      expectedProjectRevision: current.status.projectRevision,
    };
  };

  const placement = (drop?: MediaDrop) => ({
    ...catalogOperationContext(),
    at: drop?.at ?? editTime(drop?.frame ?? frame),
    ...(drop?.target === undefined ? {} : { target: drop.target }),
  });

  const mediaPlacementAtPlayhead = (): MediaPlacementAt => ({
    ...catalogOperationContext(),
    at: editTime(Math.max(0, frameRef.current)),
  });

  const placeMediaOnNewTracks = (media: readonly string[], at: MediaPlacementAt) =>
    client.operate({ kind: "media.place-on-new-tracks", ...at, media });

  const acceptMediaPlacement = (receipt: NleStudioOperationReceipt) => {
    showProgramme();
    const item = receipt.result?.item;
    return acceptReceipt(receipt, typeof item === "string" ? item : undefined);
  };

  const processTargets = (
    medium: "audio" | "picture",
    ids: readonly string[],
    scopes: readonly NleProcessScope[] = ["item"],
  ) => {
    if (timelineIndex === undefined) return [];
    const allowItem = scopes.includes("item");
    const allowAdjust = medium === "picture" && scopes.includes("adjust");
    return timelineIndex.itemsInOrder(timelineIndex.editable(ids)).filter(item =>
      (allowItem && item.kind === "present" && item.signals[medium])
      || (allowAdjust && item.kind === "adjust"));
  };

  const applyLutAssetInSession = async (
    initialSession: NleStudioOpenProjection,
    lutPath: string,
    targetItem?: string,
    targetStack?: string,
    drop?: MediaDrop,
  ) => {
    let current = initialSession;
    const targets = targetItem !== undefined
      ? [targetItem]
      : drop?.target !== undefined
        ? []
        : processTargets("picture", selection, ["item", "adjust"]).map(item => item.id);
    const hasColorFine = current.catalog.entries.some(item => item.package === "@hypit/color-fine" && item.offering === "grade");
    if (!hasColorFine) {
      await ensureGlobalLibraryPackage({ projectId: client.projectId, package: "@hypit/color-fine" });
      await refreshGlobalLibrary();
      current = await client.refreshOpen(current, { status: current.status, invalidated: ["catalog"] });
      storeSession(current);
    }
    const baseCtx = {
      composition: current.timeline.scene.composition,
      expectedProjectRevision: current.status.projectRevision,
    };
    if (targetStack !== undefined) {
      const receipt = await client.operate({
        ...baseCtx,
        kind: "process.materialize",
        package: "@hypit/color-fine",
        offering: "grade",
        target: { kind: "stack", stack: targetStack },
        assets: { lut: lutPath },
      });
      showProgramme();
      selectItems([]);
      setTrackSelection(targetStack);
      requestInspectorTab("process", targetStack);
      await acceptReceipt(receipt, undefined, { waitForInspector: true });
    } else if (targets.length > 0) {
      const receipt = await client.operate({
        ...baseCtx,
        kind: "process.materialize",
        package: "@hypit/color-fine",
        offering: "grade",
        target: { kind: "items", items: targets },
        assets: { lut: lutPath },
      });
      await acceptReceipt(receipt, targets[0]);
    } else {
      const receipt = await client.operate({
        ...baseCtx,
        kind: "adjust.materialize",
        package: "@hypit/color-fine",
        offering: "grade",
        at: drop?.at ?? editTime(drop?.frame ?? frameRef.current),
        ...(drop?.target === undefined ? {} : { target: drop.target }),
        assets: { lut: lutPath },
      });
      const targetId = typeof receipt.result?.item === "string" ? receipt.result.item : undefined;
      await acceptReceipt(receipt, targetId);
    }
  };

  const applyLutAsset = (entry: NleStudioMediaEntry, targetItem?: string, targetStack?: string, drop?: MediaDrop) => {
    void perform(async () => {
      const current = sessionRef.current;
      if (current === undefined) return;
      await applyLutAssetInSession(current, entry.id, targetItem, targetStack, drop);
    });
  };

  const downloadGlobalCard = (cardId: string, onDownloaded?: () => void) => {
    void perform(async () => {
      setEnsuringKey(cardId);
      try {
        await prepareGlobalLibraryCard({ cardId, locale });
        await refreshGlobalLibrary();
        onDownloaded?.();
      } finally {
        setEnsuringKey(prev => (prev === cardId ? undefined : prev));
      }
    });
  };

  const materialize = (
    entry: StudioCatalogActivation,
    drop: MediaDrop | undefined,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => place({
    ...placement(drop),
    kind: "component.materialize",
    package: entry.package,
    offering: entry.offering,
    ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
    ...(entry.durationOverride === undefined ? {} : { duration: entry.durationOverride }),
    ...(entry.frameOverride === undefined ? {} : { frame: entry.frameOverride }),
    ...(entry.transformOverride === undefined ? {} : { transform: entry.transformOverride }),
    ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
    ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
  }, drop !== undefined, run);

  const materializeProcess = (
    entry: StudioCatalogActivation,
    target?: string,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void> = perform,
  ) => {
    const items = target === undefined ? selection : [target];
    const afterGestures = target !== undefined;
    if (items.length === 0) return;
    return run(async () => {
      const status = (afterGestures ? currentGestureTimeline() : sessionRef.current!).status;
      const receipt = await client.operate({
        ...catalogOperationContext(),
        kind: "process.materialize",
        package: entry.package,
        offering: entry.offering,
        target: { kind: "items", items },
        ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
        ...(entry.controlTimeOverride === undefined ? {} : { controlTime: entry.controlTimeOverride }),
        ...(entry.activeRangeOverride === undefined ? {} : { activeRange: entry.activeRangeOverride }),
        ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
        ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
        expectedProjectRevision: status.projectRevision,
      });
      if (target !== undefined) showProgramme();
      const focusTarget = target ?? (items.length === 1 ? items[0] : undefined);
      if (focusTarget !== undefined) requestInspectorTab("process", focusTarget);
      await acceptReceipt(receipt, target);
    }, { afterGestures });
  };

  const materializeStackProcess = (
    entry: StudioCatalogActivation,
    stackId: string,
    afterGestures = false,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void> = perform,
  ) => run(async () => {
    const status = (afterGestures ? currentGestureTimeline() : sessionRef.current!).status;
    const receipt = await client.operate({
      ...catalogOperationContext(),
      kind: "process.materialize",
      package: entry.package,
      offering: entry.offering,
      target: { kind: "stack", stack: stackId },
      ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
      ...(entry.controlTimeOverride === undefined ? {} : { controlTime: entry.controlTimeOverride }),
      ...(entry.activeRangeOverride === undefined ? {} : { activeRange: entry.activeRangeOverride }),
      ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
      ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
      expectedProjectRevision: status.projectRevision,
    });
    showProgramme();
    selectItems([]);
    setTrackSelection(stackId);
    requestInspectorTab("process", stackId);
    await acceptReceipt(receipt, undefined, { waitForInspector: true });
  }, { afterGestures });

  const materializeTrackProcess = (
    entry: StudioCatalogActivation,
    trackId: string,
    afterGestures = false,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void> = perform,
  ) => run(async () => {
    const status = (afterGestures ? currentGestureTimeline() : sessionRef.current!).status;
    const receipt = await client.operate({
      ...catalogOperationContext(),
      kind: "process.materialize",
      package: entry.package,
      offering: entry.offering,
      target: { kind: "audio-track", track: trackId },
      ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
      ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
      ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
      expectedProjectRevision: status.projectRevision,
    });
    showProgramme();
    selectItems([]);
    setTrackSelection(trackId);
    requestInspectorTab("process", trackId);
    await acceptReceipt(receipt, undefined, { waitForInspector: true });
  }, { afterGestures });

  const materializeBusProcess = (
    entry: StudioCatalogActivation,
    busId: string,
    afterGestures = false,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void> = perform,
  ) => run(async () => {
    const current = afterGestures ? currentGestureTimeline() : sessionRef.current!;
    const receipt = await client.operate({
      ...catalogOperationContext(),
      kind: "process.materialize",
      package: entry.package,
      offering: entry.offering,
      target: { kind: "audio-bus", bus: busId },
      ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
      ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
      ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
      expectedProjectRevision: current.status.projectRevision,
    });
    showProgramme();
    selectItems([]);
    focusBus(busId, true);
    requestInspectorTab("mix", current.timeline.scene.composition);
    await acceptReceipt(receipt, undefined, { waitForInspector: true });
  }, { afterGestures });

  const materializeAdjust = (
    entry: Extract<StudioCatalogActivation, { kind: "process" }>,
    drop: MediaDrop | undefined,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => place({
    ...placement(drop),
    kind: "adjust.materialize",
    package: entry.package,
    offering: entry.offering,
    ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
    ...(entry.durationOverride === undefined ? {} : { duration: entry.durationOverride }),
    ...(entry.controlTimeOverride === undefined ? {} : { controlTime: entry.controlTimeOverride }),
    ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
    ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
  }, drop !== undefined, run);

  const materializeSelectedTransition = (
    entry: Extract<StudioCatalogActivation, { kind: "transition" }>,
    drop: MediaDrop | undefined,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => {
    if (timelineIndex === undefined) return;
    const cuts = timelineIndex.transitionTargets;
    const currentFrame = frameRef.current;
    const transitionItems = new Set(cuts.flatMap(cut => [cut.outgoing, cut.incoming]));
    const cutSelection = selection.filter(id => transitionItems.has(id));
    const atPlayhead = cuts.filter(cut => cut.transition === undefined && cut.frame === currentFrame
      && (cutSelection.length === 0 || cutSelection.includes(cut.outgoing) || cutSelection.includes(cut.incoming)));
    const cut = drop !== undefined ? drop.transitionCut : cutSelection.length === 2
      ? cuts.find(value => cutSelection.includes(value.outgoing) && cutSelection.includes(value.incoming))
      : cutSelection.length <= 1 && atPlayhead.length === 1 ? atPlayhead[0] : undefined;
    const editableActiveTransition = activeTransition !== undefined
      && cuts.some(candidate => candidate.transition === activeTransition)
      ? activeTransition : undefined;
    const transitionId = drop === undefined ? editableActiveTransition ?? cut?.transition : cut?.transition;
    const offering = {
      ...catalogOperationContext(),
      package: entry.package,
      offering: entry.offering,
      ...(entry.parametersOverride === undefined ? {} : { parameters: entry.parametersOverride }),
      ...(entry.durationOverride === undefined ? {} : { duration: entry.durationOverride }),
      ...(entry.assetsOverride === undefined ? {} : { assets: entry.assetsOverride }),
      ...(entry.displayName === undefined ? {} : { name: entry.displayName }),
    };
    if (transitionId !== undefined) return place({ ...offering, kind: "transition.replace", transition: transitionId }, drop !== undefined, run);
    if (cut !== undefined) return place({ ...offering, kind: "transition.materialize", items: [cut.outgoing, cut.incoming] }, drop !== undefined, run);
    onFailure(nleT("studio.transitionNeedsAdjacent"));
  };

  const activateCatalogEntryDirect = (
    entry: StudioCatalogActivation,
    drop?: MediaDrop,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void> = perform,
  ) => {
    if (session === undefined || timelineIndex === undefined) return;
    switch (entry.kind) {
      case "component": return materialize(entry, drop, run);
      case "transition": return materializeSelectedTransition(entry, drop, run);
      case "process": {
        const canAdjust = entry.medium === "picture" && entry.scopes.includes("adjust");
        const canStack = entry.medium === "picture" && entry.scopes.includes("item") && !isEdgeTimedProcessBlockedForStack(entry);
        const activeRow = selectedTrack === undefined
          ? undefined
          : session.timeline.scene.tracks.find(item => item.id === selectedTrack);
        if (drop?.busProcess !== undefined && entry.medium === "audio" && entry.scopes.includes("bus")) {
          return materializeBusProcess(entry, drop.busProcess, true, run);
        } else if (drop?.stackProcess !== undefined && canStack) {
          return materializeStackProcess(entry, drop.stackProcess, true, run);
        } else if (drop?.trackProcess !== undefined && entry.medium === "audio" && entry.scopes.includes("track")) {
          return materializeTrackProcess(entry, drop.trackProcess, true, run);
        } else if (drop?.item !== undefined) {
          const target = timelineIndex.items.get(drop.item);
          const acceptsTarget = target?.kind === "adjust" ? canAdjust : entry.scopes.includes("item");
          if (acceptsTarget) return materializeProcess(entry, drop.item, run);
        } else if (drop !== undefined) {
          if (canAdjust) return materializeAdjust(entry, drop, run);
        } else if (selection.length > 0 && processTargets(entry.medium, selection, entry.scopes).length === selection.length) {
          return materializeProcess(entry, undefined, run);
        } else if (activeRow?.kind === "stack-open" && activeRow.isolate === true && !activeRow.locked && canStack) {
          return materializeStackProcess(entry, activeRow.id, false, run);
        } else if (canAdjust) {
          return materializeAdjust(entry, undefined, run);
        } else if (activeRow?.kind === "audio" && !activeRow.locked
          && entry.medium === "audio" && entry.scopes.includes("track")) {
          return materializeTrackProcess(entry, activeRow.id, false, run);
        } else if (selection.length === 0 && activeTransition === undefined && activeCrossfade === undefined && selectedTrack === undefined
          && activeInspectorTab === "mix" && entry.medium === "audio" && entry.scopes.includes("bus")) {
          const targetBus = focusedBus !== undefined && audioMixInspector?.scene.buses.some(bus => bus.id === focusedBus.id)
            ? focusedBus.id : defaultNleAudioBusId;
          return materializeBusProcess(entry, targetBus, false, run);
        }
        break;
      }
    }
  };

  const resolveDeferredDrop = (
    refreshed: NleStudioOpenProjection,
    dropComposition: string | undefined,
    dropAt: ExactTemporalValue,
    drop: MediaDrop,
    options: {
      readonly medium: "picture" | "audio" | "audiovisual";
      readonly appearance: NleTimelineAppearance;
      readonly adjust?: boolean;
      readonly checkRoom?: boolean;
      readonly allowExactStartRipple?: boolean;
    },
  ): MediaDrop => {
    if (drop.target === undefined) return { ...drop, at: dropAt };
    const refreshedIndex = createTimelineIndex(refreshed.timeline);
    const refreshedTracks = layoutTracks(refreshed.timeline.scene.tracks, 0);
    const primaryMedium: "picture" | "audio" = options.medium === "audio" ? "audio" : "picture";
    const destination = refreshed.timeline.scene.composition === dropComposition
      ? drop.target
      : { gap: true as const, medium: primaryMedium };
    const durationFrames = drop.position?.durationFrames ?? 0;
    const target = revalidateTimelineDropDestination({
      tracks: refreshedTracks,
      index: refreshedIndex,
      destination,
      medium: options.medium,
      isCompatible: track =>
        matchesTimelinePlacementTrack(track, primaryMedium, options.appearance)
        || (options.medium === "audiovisual" && matchesTimelinePlacementTrack(track, "audio", "card")),
      ...(options.checkRoom && durationFrames > 0
        ? {
            canPlaceOnTrack: (track: NleTimelineSceneTrack) => trackHasRoom(track, drop.frame, durationFrames)
              || (options.allowExactStartRipple === true
                && (track.kind === "picture" || track.kind === "signal")
                && track.items.some(clip => clip.startFrame === drop.frame)),
          }
        : {}),
      ...(options.adjust === true ? { gapOptions: { adjust: true } } : {}),
    });
    return { ...drop, at: dropAt, target };
  };

  const prepareAndActivateGlobalCard = (card: StudioGlobalLibraryPackageCard, drop?: MediaDrop) => {
    const key = card.id;
    const dropComposition = sessionRef.current?.timeline.scene.composition;
    const dropAt = drop === undefined ? undefined : (drop.at ?? editTime(drop.frame));
    void perform(async () => {
      setEnsuringKey(key);
      try {
        const prepared = await prepareGlobalLibraryCard({ cardId: card.id, projectId: client.projectId, locale });
        await refreshGlobalLibrary();
        const current = sessionRef.current;
        if (current === undefined || prepared.kind === "asset") return;
        const invalidated: NleStudioInvalidation[] = prepared.adoptedAssets.length > 0
          ? ["catalog", "media", "media-library"]
          : ["catalog"];
        const refreshed = await client.refreshOpen(current, { status: current.status, invalidated });
        storeSession(refreshed);
        const activated = refreshed.catalog.entries.find(item => item.package === card.package && item.offering === card.offering);
        if (activated !== undefined) {
          const activation = cardToActivation(activated, card, locale, prepared.resolvedAssets);
          const safeDrop = drop !== undefined && dropAt !== undefined
            ? (activation.kind === "component"
                ? resolveDeferredDrop(refreshed, dropComposition, dropAt, drop, {
                    medium: "picture",
                    appearance: activation.timeline,
                    checkRoom: true,
                  })
                : activation.kind === "process" && activation.medium === "picture" && activation.scopes.includes("adjust")
                    && drop.item === undefined && drop.stackProcess === undefined
                    && drop.trackProcess === undefined && drop.busProcess === undefined
                  ? resolveDeferredDrop(refreshed, dropComposition, dropAt, drop, {
                      medium: "picture",
                      appearance: "bar",
                      adjust: true,
                      checkRoom: true,
                    })
                  : { ...drop, at: dropAt })
            : undefined;
          await activateCatalogEntryDirect(activation, safeDrop, operation => operation());
        }
      } finally {
        setEnsuringKey(prev => (prev === key ? undefined : prev));
      }
    });
  };

  const activateCatalogEntry = (entry: StudioCatalogActivation, drop?: MediaDrop) => {
    if (session !== undefined && entry.cardId !== undefined && cardNeedsAssetPreparation(entry.assetsOverride)) {
      const matchedCard = (globalLibrary?.cards ?? []).find(
        (card): card is StudioGlobalLibraryPackageCard => card.kind !== "asset" && card.id === entry.cardId,
      );
      if (matchedCard !== undefined) {
        const companions = resolveCardAdoptedAssets(matchedCard, session.media.entries);
        if (companions.allResolved) {
          void activateCatalogEntryDirect({ ...entry, assetsOverride: companions.resolved }, drop);
          return;
        }
        prepareAndActivateGlobalCard(matchedCard, drop);
        return;
      }
    }
    void activateCatalogEntryDirect(entry, drop);
  };

  const addProjectMedia = (entry: NleStudioMediaEntry) => {
    if (entry.kind === "lut") {
      applyLutAsset(entry);
      return;
    }
    const at = mediaPlacementAtPlayhead();
    void perform(async () => acceptMediaPlacement(await placeMediaOnNewTracks([entry.id], at)));
  };

  const dropProjectMedia = (entry: NleStudioMediaEntry, drop: MediaDrop) => {
    if (session === undefined) return;
    if (entry.kind === "lut") {
      applyLutAsset(entry, drop.item, drop.stackProcess, drop);
      return;
    }
    if (drop.target === undefined || drop.position === undefined) return;
    if (busyRef.current) { onFailure(nleT("studio.busyEditing")); return; }
    const request: NleStudioMediaDrop = {
      kind: "media.drop",
      ...catalogOperationContext(),
      media: entry.id,
      at: drop.at ?? editTime(drop.frame),
      target: drop.target,
    };
    const key = JSON.stringify(request);
    const previewForTarget = resolvedMediaDrop?.scope === mediaDropScope(request, session.media.generation)
      ? resolvedMediaDrop : undefined;
    const confirmed = previewForTarget?.key === key ? previewForTarget : undefined;
    const position = drop.position;
    const source = mediaPreview ?? (session.media.derivedViews ? mediaDragSource(entry) : undefined);
    const draft: TimelinePlacementDraft = {
      position,
      appearance: "card",
      label: entry.name,
      target: drop.target,
      ...(source === undefined ? {} : { preview: source }),
      ...(drop.snapFrame === undefined ? {} : { snapFrame: drop.snapFrame }),
    };
    setPendingMediaDrop({ composition: request.composition, draft });
    void perform(async () => {
      try {
        const current = currentGestureTimeline();
        const acceptedRequest = { ...request, expectedProjectRevision: current.status.projectRevision };
        const cached = request.expectedProjectRevision === acceptedRequest.expectedProjectRevision
          && session.media.generation === current.media.generation ? confirmed?.preview : undefined;
        const preview = cached ?? await client.readMediaDrop(acceptedRequest);
        const pending = {
          composition: request.composition,
          draft: { ...draft, shifted: preview.shifted, position: { ...position, durationFrames: preview.durationFrames } },
        };
        setPendingMediaDrop(pending);
        const receipt = await client.operate(acceptedRequest);
        const item = receipt.result?.item;
        if (typeof item === "string") setPendingMediaDrop({ ...pending, item });
        await acceptMediaPlacement(receipt);
      } finally {
        setPendingMediaDrop(undefined);
      }
    }, { afterGestures: true });
  };

  const ensureAndPlaceGlobalAsset = (card: StudioGlobalLibraryAssetCard, drop?: MediaDrop) => {
    const existing = findAdoptedLibraryAsset(sessionRef.current?.media.entries ?? [], card.asset);
    if (existing !== undefined) {
      if (card.assetKind === "lut") {
        applyLutAsset(existing, drop?.item, drop?.stackProcess, drop);
      } else if (card.assetKind === "audio" || card.assetKind === "video" || card.assetKind === "image") {
        if (drop !== undefined) dropProjectMedia(existing, drop);
        else addProjectMedia(existing);
      }
      return;
    }
    const key = card.id;
    const dropComposition = sessionRef.current?.timeline.scene.composition;
    const dropAt = drop === undefined ? undefined : (drop.at ?? editTime(drop.frame));
    void perform(async () => {
      setEnsuringKey(key);
      try {
        const prepared = await prepareGlobalLibraryCard({ cardId: card.id, projectId: client.projectId, locale });
        await refreshGlobalLibrary();
        const current = sessionRef.current;
        if (current === undefined || prepared.kind !== "asset") return;
        const refreshed = await client.refreshOpen(current, { status: current.status, invalidated: ["media", "media-library"] });
        storeSession(refreshed);
        if (prepared.adoptedPath === undefined) return;
        if (card.assetKind === "lut") {
          const safeDrop = drop !== undefined && dropAt !== undefined
            ? resolveDeferredDrop(refreshed, dropComposition, dropAt, drop, {
                medium: "picture",
                appearance: "bar",
                adjust: true,
                checkRoom: true,
              })
            : drop;
          await applyLutAssetInSession(refreshed, prepared.adoptedPath, safeDrop?.item, safeDrop?.stackProcess, safeDrop);
          return;
        }
        if (card.assetKind === "audio" || card.assetKind === "video" || card.assetKind === "image") {
          const baseCtx = {
            composition: refreshed.timeline.scene.composition,
            expectedProjectRevision: refreshed.status.projectRevision,
          };
          if (drop?.target !== undefined && dropAt !== undefined) {
            const medium = card.assetKind === "audio"
              ? "audio"
              : card.assetKind === "video"
                ? "audiovisual"
                : "picture";
            const safeDrop = resolveDeferredDrop(refreshed, dropComposition, dropAt, drop, {
              medium,
              appearance: "card",
              checkRoom: true,
              allowExactStartRipple: card.assetKind !== "audio",
            });
            const receipt = await client.operate({
              kind: "media.drop",
              ...baseCtx,
              media: prepared.adoptedPath,
              at: safeDrop.at ?? dropAt,
              target: safeDrop.target!,
            });
            await acceptMediaPlacement(receipt);
          } else {
            const at: MediaPlacementAt = { ...baseCtx, at: editTime(Math.max(0, frameRef.current)) };
            await acceptMediaPlacement(await placeMediaOnNewTracks([prepared.adoptedPath], at));
          }
        }
      } finally {
        setEnsuringKey(prev => (prev === key ? undefined : prev));
      }
    });
  };

  const importProjectMedia = (files: readonly File[], folder: string | null, targetPlacement?: MediaPlacementAt) =>
    void perform(async () => {
      if (targetPlacement !== undefined) setFilePlacement(targetPlacement);
      const media: string[] = [];
      const failures: string[] = [];
      try {
        for (const file of files) {
          try {
            const imported = await client.importMedia(file, folder);
            const id = imported.reference.path;
            if (typeof id !== "string" || id.length === 0) throw new Error(nleT("studio.importMissingRef"));
            media.push(id);
          } catch (error) {
            failures.push(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (media.length > 0) {
          const latest = sessionRef.current;
          if (latest !== undefined) {
            storeSession(await client.refreshOpen(latest, { status: latest.status, invalidated: ["media", "media-library"] }));
          }
        }
        if (targetPlacement !== undefined && media.length > 0) {
          let receipt: NleStudioOperationReceipt;
          try {
            receipt = await placeMediaOnNewTracks(media, {
              ...targetPlacement,
              expectedProjectRevision: currentGestureTimeline().status.projectRevision,
            });
          } catch (error) {
            failures.push(nleT("studio.importedNotPlaced", { count: media.length, error: error instanceof Error ? error.message : String(error) }));
            onFailure(failures.join("; "));
            return;
          }
          await acceptMediaPlacement(receipt);
        }
        if (failures.length > 0) onFailure(failures.join("; "));
      } finally {
        setFilePlacement(undefined);
      }
    }, { afterGestures: true });

  const changeMediaLibrary = (change: ProjectMediaLibraryChange) => {
    const library = sessionRef.current?.mediaLibrary;
    if (library?.state !== "available") return;
    void enqueue(async () => {
      onFailure(undefined);
      try {
        await client.editMediaLibrary({ ...change, expectedRevision: library.revision });
        const latest = sessionRef.current;
        if (latest !== undefined) {
          storeSession(await client.refreshOpen(latest, { status: latest.status, invalidated: ["media-library"] }));
        }
      } catch (error) {
        const current = sessionRef.current;
        if (current) storeSession(await client.refreshOpen(current, { status: current.status, invalidated: ["media-library"] }));
        throw error;
      }
    });
  };

  const changeMediaAsset = (change: ProjectMediaAssetChange) => void enqueue(async () => {
    const current = sessionRef.current;
    if (current === undefined) return;
    onFailure(undefined);
    await client.editMediaAsset({ ...change, expectedGeneration: current.media.generation });
    const latest = sessionRef.current;
    if (latest !== undefined) {
      storeSession(await client.refreshOpen(latest, {
        status: latest.status,
        invalidated: change.kind === "asset.remove"
          ? ["media", "media-library"]
          : change.kind === "asset.reinterpret"
            ? ["media", "timeline", "canvas", "inspector", "preview"]
            : ["media", "timeline", "canvas", "inspector"],
      }));
    }
    if (change.kind === "asset.remove") clearRemovedSource(change.asset.path);
  });

  moveDraggedMediaRef.current = (asset, folder) =>
    changeMediaLibrary({ kind: "asset.move", asset: { path: asset }, folder });

  dropAssetRef.current = drop => {
    if (session === undefined) return;
    if (drop.id.startsWith(stockAssetDragPrefix)) {
      const matchedAssetCard = (globalLibrary?.cards ?? []).find(
        (card): card is StudioGlobalLibraryAssetCard =>
          card.kind === "asset" && stockAssetDragId(card.id) === drop.id,
      );
      if (matchedAssetCard !== undefined) ensureAndPlaceGlobalAsset(matchedAssetCard, drop);
      return;
    }
    const matchedCard = (globalLibrary?.cards ?? []).find(
      (card): card is StudioGlobalLibraryPackageCard =>
        card.kind !== "asset" && `catalog:${card.kind}:${card.package}:${card.offering}:${card.id}` === drop.id,
    );
    if (matchedCard !== undefined) {
      const base = session.catalog.entries.find(item => item.package === matchedCard.package && item.offering === matchedCard.offering);
      const companions = resolveCardAdoptedAssets(matchedCard, session.media.entries);
      if (base === undefined || !companions.allResolved) {
        prepareAndActivateGlobalCard(matchedCard, drop);
        return;
      }
      activateCatalogEntryDirect(cardToActivation(base, matchedCard, locale, companions.resolved), drop);
      return;
    }
    const entry = session.catalog.entries.find(item => catalogDragId(item) === drop.id);
    if (entry !== undefined) {
      activateCatalogEntry(entry, drop);
      return;
    }
    const asset = mediaByPath.get(drop.id);
    if (asset !== undefined) dropProjectMedia(asset, drop);
  };

  return {
    globalLibrary,
    ensuringKey,
    assetDrag,
    catalogDrag,
    floatingDrag,
    placementDraft,
    mediaDropBlocked,
    mediaByPath,
    fileDragOverTimeline,
    setFileDragOverTimeline,
    filePlacement,
    mediaPlacementAtPlayhead,
    processTargets,
    applyLutAsset,
    downloadGlobalCard,
    prepareAndActivateGlobalCard,
    ensureAndPlaceGlobalAsset,
    addProjectMedia,
    importProjectMedia,
    changeMediaLibrary,
    changeMediaAsset,
    activateCatalogEntry,
  };
}
