import type { ProjectAssetChange } from "@hypit/media/asset/service";
import { defaultNleAudioBusId, type NleProcessScope } from "@hypit/nle";
import type {
  NleStudioCatalogEntry,
  NleStudioInvalidation,
  NleStudioMediaDrop,
  NleStudioMediaDropPreview,
  NleStudioMediaEntry,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
} from "@hypit/nle/session/protocol";
import { mediaFileLabel } from "@hypit/nle/session/shared";
import type { TimelineIndex } from "@hypit/nle/timeline";
import { parsePackPackageName } from "@hypit/project";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  ApplicationApiError,
  fetchPacks,
  isPackAuthError,
  launchAccountLoginInNewTab,
  openExternalUrl,
  packUnlockUrl,
  subscribeApplicationEvents,
} from "../api.js";
import { getActiveLocale } from "../shared/i18n.js";
import {
  adoptPackItems,
  fetchPackCards,
  installPack,
  packCardKey,
  resolvePackText,
  type NleAudioMixInspectorScene,
  type NleSessionClient,
  type StudioPackAssetCard,
  type StudioPackCardGroup,
  type StudioPackOfferingCard,
} from "./api.js";
import {
  catalogDragId,
  isEdgeTimedProcessBlockedForStack,
} from "./catalogDrag.js";
import { nleT } from "./i18n.js";
import { mediaDragSource, type MediaDrop, type TimelinePlacementDraft } from "./mediaDrag.js";
import type { TimelineInteraction } from "./timeline-interaction.js";
import { useAssetDrag } from "./useAssetDrag.js";

const packEventKinds: ReadonlySet<string> = new Set(["packs.changed"]);

/** Asked when a project has a component from another version of the installed Pack. */
export type ComponentConflict = {
  readonly title: string;
  /** Absent when the copy in the project does not have what was chosen. */
  readonly onKeep?: () => void;
  readonly onReplace: () => void;
};

/** A replaced component changes the clips that use it, so everything drawn from the project is read again. */
const replacedComponentViews: readonly NleStudioInvalidation[] = ["project", "timeline", "canvas", "inspector", "media", "catalog", "preview"];

export type MediaPlacementAt = Omit<Extract<NleStudioOperation, { kind: "media.place-on-new-tracks" }>, "kind" | "media">;

function mediaDropScope(drop: NleStudioMediaDrop, mediaGeneration: number): string {
  return JSON.stringify([drop.composition, drop.expectedRevision, mediaGeneration, drop.media, drop.target]);
}

export type CatalogAndMediaActionsOptions = {
  readonly client: NleSessionClient;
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
  readonly audioMixInspector: { readonly scene: NleAudioMixInspectorScene; readonly revision: string } | undefined;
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
  ) => Promise<NleStudioOpenProjection | undefined>;
  readonly currentGestureTimeline: () => NleStudioOpenProjection;
  readonly place: (
    operation: NleStudioOperation,
    afterGestures?: boolean,
    run?: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => Promise<void>;
  readonly showProgramme: () => void;
  readonly stopPlayback: () => void;
  readonly clearRemovedSource: (path: string) => void;
  readonly selectItems: (ids: readonly string[]) => void;
  readonly setTrackSelection: (trackId: string | undefined) => void;
  readonly focusBus: (busId: string, bumpToken?: boolean) => void;
  readonly requestInspectorTab: (id: string, target: string) => void;
  readonly onFailure: (
    message: string | undefined,
    action?: { readonly label: string; readonly onClick: () => void },
  ) => void;
};

/**
 * Owns the cards of installed Packs (`GET /api/packs/cards`), asset/preset drag-and-drop preview preflight,
 * audiovisual media import/library mutations, pure-local batch Pack adoption (`POST /api/packs/adopt`),
 * and unidirectional component/process/adjust/transition materialization into the active composition.
 */
export function useCatalogAndMediaActions({
  client,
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
  stopPlayback,
  clearRemovedSource,
  selectItems,
  setTrackSelection,
  focusBus,
  requestInspectorTab,
  onFailure,
}: CatalogAndMediaActionsOptions) {
  const [packs, setPacks] = useState<readonly StudioPackCardGroup[]>([]);
  /** Installed versions of the Packs that do not come with Hypit. */
  const [communityPacks, setCommunityPacks] = useState<ReadonlyMap<string, number | undefined>>(new Map());
  const [componentConflict, setComponentConflict] = useState<ComponentConflict>();
  const comparedComponents = useRef(new Set<string>());
  const [ensuringKey, setEnsuringKey] = useState<string>();
  const reinstallingPacks = useRef<Set<string>>(new Set());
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

  useEffect(() => {
    let latest = 0;
    const refresh = () => {
      const request = ++latest;
      void Promise.all([fetchPackCards(), fetchPacks()]).then(
        ([cards, installed]) => {
          if (request !== latest) return;
          setPacks(cards.packs);
          setCommunityPacks(new Map(installed.filter(pack => pack.state === "ready" && pack.bundled !== true).map(pack => [pack.id, pack.version])));
        },
        (error: unknown) => { if (request === latest) onFailure(error instanceof Error ? error.message : String(error)); },
      );
    };
    refresh();
    const unsubscribe = subscribeApplicationEvents(refresh, { kinds: packEventKinds });
    return () => {
      latest += 1;
      unsubscribe();
    };
  }, [onFailure]);

  const assetDrag = useAssetDrag(
    timelineIndex,
    timelineInteraction,
    frame,
    playheadTimeRef.current,
    busy,
    drop => dropAssetRef.current(drop),
    (asset, folder) => moveDraggedMediaRef.current(asset, folder),
    stopPlayback,
  );

  const mediaDrag = assetDrag.drag?.kind === "media" ? assetDrag.drag : undefined;
  const candidate = mediaDrag?.drop;
  const mediaDropRequest: NleStudioMediaDrop | undefined = session === undefined || candidate?.target === undefined
    ? undefined
    : {
        kind: "media.drop",
        composition: session.timeline.scene.composition,
        expectedRevision: session.status.revision,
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
      expectedRevision: current.status.revision,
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

  const reinstallPack = (packId: string) => {
    if (reinstallingPacks.current.has(packId)) return;
    reinstallingPacks.current.add(packId);
    onFailure(undefined);
    void (async () => {
      try {
        // Another version is installed only when the user updates the Pack.
        const version = communityPacks.get(packId);
        await installPack({ packId, force: true, ...(version === undefined ? {} : { version }) });
      } catch (error) {
        if (isPackAuthError(error)) {
          onFailure(nleT("bin.packError.signIn"), {
            label: nleT("bin.packError.signInAction"),
            onClick: () => {
              onFailure(undefined);
              void launchAccountLoginInNewTab().catch(loginError => {
                onFailure(loginError instanceof Error ? loginError.message : String(loginError));
              });
            },
          });
          return;
        }
        if (error instanceof ApplicationApiError && error.code === "entitlement_required") {
          const unlockUrl = packUnlockUrl(error);
          onFailure(
            unlockUrl !== undefined ? nleT("bin.packError.unlock") : error.message,
            unlockUrl === undefined ? undefined : {
              label: nleT("bin.packError.unlockAction"),
              onClick: () => {
                onFailure(undefined);
                openExternalUrl(unlockUrl);
              },
            },
          );
          return;
        }
        onFailure(error instanceof Error ? error.message : String(error));
      } finally {
        reinstallingPacks.current.delete(packId);
      }
    })();
  };

  const materialize = (
    entry: NleStudioCatalogEntry,
    drop: MediaDrop | undefined,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => place({
    ...placement(drop),
    kind: "component.materialize",
    package: entry.package,
    offering: entry.offering,
  }, drop !== undefined, run);

  const materializeProcess = (
    entry: NleStudioCatalogEntry,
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
        expectedRevision: status.revision,
      });
      if (target !== undefined) showProgramme();
      const focusTarget = target ?? (items.length === 1 ? items[0] : undefined);
      if (focusTarget !== undefined) requestInspectorTab("process", focusTarget);
      await acceptReceipt(receipt, target);
    }, { afterGestures });
  };

  const materializeStackProcess = (
    entry: NleStudioCatalogEntry,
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
      expectedRevision: status.revision,
    });
    showProgramme();
    selectItems([]);
    setTrackSelection(stackId);
    requestInspectorTab("process", stackId);
    await acceptReceipt(receipt, undefined, { waitForInspector: true });
  }, { afterGestures });

  const materializeTrackProcess = (
    entry: NleStudioCatalogEntry,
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
      expectedRevision: status.revision,
    });
    showProgramme();
    selectItems([]);
    setTrackSelection(trackId);
    requestInspectorTab("process", trackId);
    await acceptReceipt(receipt, undefined, { waitForInspector: true });
  }, { afterGestures });

  const materializeBusProcess = (
    entry: NleStudioCatalogEntry,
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
      expectedRevision: current.status.revision,
    });
    showProgramme();
    selectItems([]);
    focusBus(busId, true);
    requestInspectorTab("mix", current.timeline.scene.composition);
    await acceptReceipt(receipt, undefined, { waitForInspector: true });
  }, { afterGestures });

  const materializeAdjust = (
    entry: Extract<NleStudioCatalogEntry, { kind: "process" }>,
    drop: MediaDrop | undefined,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void>,
  ) => place({
    ...placement(drop),
    kind: "adjust.materialize",
    package: entry.package,
    offering: entry.offering,
  }, drop !== undefined, run);

  const materializeSelectedTransition = (
    entry: Extract<NleStudioCatalogEntry, { kind: "transition" }>,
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
    };
    if (transitionId !== undefined) return place({ ...offering, kind: "transition.replace", transition: transitionId }, drop !== undefined, run);
    if (cut !== undefined) return place({ ...offering, kind: "transition.materialize", items: [cut.outgoing, cut.incoming] }, drop !== undefined, run);
    onFailure(nleT("studio.transitionNeedsAdjacent"));
  };

  const placeCatalogEntry = (
    entry: NleStudioCatalogEntry,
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

  // An answer to the question below may come after the timeline changed.
  const latestPlaceCatalogEntry = useRef(placeCatalogEntry);
  latestPlaceCatalogEntry.current = placeCatalogEntry;

  /** Explains why a Pack could not be used, and offers what helps. */
  const handlePackAdoptMismatch = (packId: string, error: unknown): boolean => {
    if (error instanceof ApplicationApiError && error.code === "pack-component-incompatible") {
      const missing = Array.isArray(error.details?.missing) ? error.details.missing as readonly { readonly symbol?: unknown }[] : [];
      const names = missing.flatMap(entry => (typeof entry.symbol === "string" ? [entry.symbol] : []));
      onFailure(names.length === 0 ? error.message : nleT("bin.packConflict.incompatible", { names: names.join(", ") }));
      return true;
    }
    if (error instanceof ApplicationApiError && error.code === "pack-item-missing") {
      onFailure(error.message, {
        label: nleT("bin.packError.reinstallAction"),
        onClick: () => {
          onFailure(undefined);
          reinstallPack(packId);
        },
      });
      return true;
    }
    return false;
  };

  /** Copies one component of an installed Pack into the project and shows the result. */
  const adoptComponent = async (packageName: string, offering: string, existing?: "keep" | "replace") => {
    const parsed = parsePackPackageName(packageName)!;
    const adopted = await adoptPackItems({
      projectId: client.projectId,
      items: [{ kind: "component", packId: parsed.packId, slug: parsed.slug, offering }],
      ...(existing === undefined ? {} : { existing }),
    });
    const current = sessionRef.current;
    if (current === undefined) return;
    const invalidated: readonly NleStudioInvalidation[] = existing === "replace"
      ? replacedComponentViews
      : adopted.assets.length > 0 ? ["catalog", "media"] : ["catalog"];
    storeSession(await client.refreshOpen(current, { status: current.status, invalidated }));
  };

  const adoptPackOffering = (card: StudioPackOfferingCard, existing?: "replace") => {
    if (parsePackPackageName(card.package) === undefined) return;
    const key = packCardKey(card.packId, card.id);
    void perform(async () => {
      setEnsuringKey(key);
      try {
        await adoptComponent(card.package, card.offering, existing);
      } catch (error) {
        const code = error instanceof ApplicationApiError ? error.code : undefined;
        const missing = error instanceof ApplicationApiError ? error.details?.itemKind : undefined;
        if (existing === undefined && (code === "pack-component-exists" || (code === "pack-item-missing" && missing === "offering"))) {
          // The copy in the project is from another version, without this Offering. Keeping it would not add the card.
          setComponentConflict({
            title: resolvePackText(card.title, getActiveLocale()) || card.offering,
            onReplace: () => adoptPackOffering(card, "replace"),
          });
          return;
        }
        if (handlePackAdoptMismatch(card.packId, error)) return;
        throw error;
      } finally {
        setEnsuringKey(prev => (prev === key ? undefined : prev));
      }
    });
  };

  /**
   * Uses a catalog entry on the timeline. For a component of a community Pack it first asks whether an older copy in
   * the project stays or is replaced. The project remembers the answer until the Pack is updated again.
   */
  const activateCatalogEntry = (entry: NleStudioCatalogEntry, drop?: MediaDrop) => {
    const component = parsePackPackageName(entry.package);
    const pack = component === undefined || !communityPacks.has(component.packId) ? undefined
      : packs.find(candidate => candidate.id === component.packId);
    const key = `${client.projectId}:${entry.package}@${pack?.revision}`;
    if (component === undefined || pack === undefined || comparedComponents.current.has(key)) {
      placeCatalogEntry(entry, drop);
      return;
    }
    const use = () => {
      comparedComponents.current.add(key);
      latestPlaceCatalogEntry.current(entry, drop);
    };
    const settle = (existing: "keep" | "replace") => void (async () => {
      let settled = false;
      await perform(async () => {
        try {
          await adoptComponent(entry.package, entry.offering, existing);
          settled = true;
        } catch (error) {
          if (!handlePackAdoptMismatch(component.packId, error)) throw error;
        }
      });
      if (settled) use();
    })();
    void adoptPackItems({
      projectId: client.projectId,
      items: [{ kind: "component", ...component, offering: entry.offering }],
    }).then(use, (error: unknown) => {
      if (!(error instanceof ApplicationApiError) || error.code !== "pack-component-exists") {
        // The copy in the project works without the installed Pack.
        use();
        return;
      }
      const card = pack.cards.find(candidate =>
        candidate.kind === "offering" && candidate.package === entry.package && candidate.offering === entry.offering);
      setComponentConflict({
        title: card === undefined ? entry.title : resolvePackText(card.title, getActiveLocale()),
        onKeep: () => settle("keep"),
        onReplace: () => settle("replace"),
      });
    });
  };

  const addProjectMedia = (entry: NleStudioMediaEntry) => {
    const at = mediaPlacementAtPlayhead();
    void perform(async () => { await acceptMediaPlacement(await placeMediaOnNewTracks([entry.id], at)); });
  };

  const dropProjectMedia = (entry: NleStudioMediaEntry, drop: MediaDrop) => {
    if (session === undefined) return;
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
        const acceptedRequest = { ...request, expectedRevision: current.status.revision };
        const cached = request.expectedRevision === acceptedRequest.expectedRevision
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

  const adoptPackAsset = (card: StudioPackAssetCard) => {
    const key = packCardKey(card.packId, card.id);
    void perform(async () => {
      setEnsuringKey(key);
      try {
        await adoptPackItems({
          projectId: client.projectId,
          items: [{ kind: "asset", packId: card.packId, path: card.asset }],
        });
        const current = sessionRef.current;
        if (current === undefined) return;
        storeSession(await client.refreshOpen(current, { status: current.status, invalidated: ["media"] }));
      } catch (error) {
        if (handlePackAdoptMismatch(card.packId, error)) return;
        throw error;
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
            storeSession(await client.refreshOpen(latest, { status: latest.status, invalidated: ["media"] }));
          }
        }
        if (targetPlacement !== undefined && media.length > 0) {
          let receipt: NleStudioOperationReceipt;
          try {
            receipt = await placeMediaOnNewTracks(media, {
              ...targetPlacement,
              expectedRevision: currentGestureTimeline().status.revision,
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

  const changeMediaAsset = (change: ProjectAssetChange) => void enqueue(async () => {
    const current = sessionRef.current;
    if (current === undefined) return;
    onFailure(undefined);
    try {
      const result = await client.editMediaAsset({ ...change, expectedGeneration: current.media.generation });
      const latest = sessionRef.current;
      if (latest !== undefined) {
        const rewrotePaths = result.rewrites !== undefined && Object.keys(result.rewrites).length > 0;
        const invalidated: NleStudioInvalidation[] = change.kind === "asset.reinterpret"
          ? ["media", "timeline", "canvas", "inspector", "preview"]
          : rewrotePaths
            ? ["project", "media", "timeline", "canvas", "inspector", "preview"]
            : change.kind === "asset.rename" || change.kind === "asset.move"
              ? ["project", "media", "timeline", "canvas", "inspector"]
              : ["media"];
        storeSession(await client.refreshOpen(latest, {
          status: latest.status,
          invalidated,
        }));
      }
      if (change.kind === "asset.remove") clearRemovedSource(change.asset.path);
    } catch (error) {
      const latest = sessionRef.current;
      if (latest !== undefined) {
        storeSession(await client.refreshOpen(latest, { status: latest.status, invalidated: ["media"] }));
      }
      throw error;
    }
  });

  moveDraggedMediaRef.current = (asset, folder) =>
    changeMediaAsset({ kind: "asset.move", asset: { path: asset }, folder });

  dropAssetRef.current = drop => {
    if (session === undefined) return;
    const entry = session.catalog.entries.find(item => catalogDragId(item) === drop.id);
    if (entry !== undefined) {
      activateCatalogEntry(entry, drop);
      return;
    }
    const asset = mediaByPath.get(drop.id);
    if (asset !== undefined) dropProjectMedia(asset, drop);
  };

  return {
    packs,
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
    adoptPackOffering,
    adoptPackAsset,
    addProjectMedia,
    importProjectMedia,
    changeMediaAsset,
    activateCatalogEntry,
    componentConflict,
    closeComponentConflict: () => setComponentConflict(undefined),
  };
}
