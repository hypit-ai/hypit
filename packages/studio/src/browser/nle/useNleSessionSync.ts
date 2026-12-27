import type { NleAudioCrossfadeCurve } from "@hypit/nle";
import type {
  NleStudioBatchObservationResult,
  NleStudioInvalidation,
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioProcessEdit,
  NleStudioRenderSegmentsProjection,
} from "@hypit/nle/session/protocol";
import { studioFramePosition, studioFrameTime, studioPositionTime, type NleStudioPreviewTier } from "@hypit/nle/session/shared";
import type { NleEditingSurfaceCommand } from "@hypit/nle/surface";
import { createTimelineIndex, cutKey } from "@hypit/nle/timeline";
import type { PictureNodeOverride } from "@hypit/picture-program";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { getActiveLocale } from "../shared/i18n.js";
import type { NleSessionClient } from "./api.js";
import { NleDraftClient } from "./draft-client.js";
import { nleT } from "./i18n.js";
import { editableSelection, resolveGroupSelection } from "./selection.js";
import { useClipClipboard } from "./useClipClipboard.js";
import type { PlannedInspectorBatch } from "./useInspectorController.js";

type EditPosition = {
  readonly at: ExactTemporalValue;
  readonly selection: readonly string[];
  readonly transition: string | undefined;
  readonly crossfade: string | undefined;
  readonly selectedTrack: string | undefined;
};

type EditHistoryEntry = {
  readonly before: EditPosition;
  readonly after: EditPosition;
};

export type NleSessionSyncOptions = {
  readonly client: NleSessionClient;
  readonly locale: string;
  readonly connection: number;
  readonly onSessionExpired: (() => void) | undefined;
  readonly sessionRef: RefObject<NleStudioOpenProjection | undefined>;
  readonly selection: readonly string[];
  readonly selectionRef: RefObject<readonly string[]>;
  readonly transition: string | undefined;
  readonly transitionRef: RefObject<string | undefined>;
  readonly crossfade: string | undefined;
  readonly crossfadeRef: RefObject<string | undefined>;
  readonly selectedTrackRef: RefObject<string | undefined>;
  readonly selectItems: (ids: readonly string[]) => void;
  readonly setTransitionSelection: (id: string | undefined) => void;
  readonly setCrossfadeSelection: (id: string | undefined) => void;
  readonly setTrackSelection: (id: string | undefined) => void;
  readonly refreshInspector: (current: NleStudioOpenProjection) => Promise<void>;
  readonly planInspectorBatch: (nextItem?: string) => PlannedInspectorBatch;
  readonly applyInspectorBatch: (
    next: NleStudioOpenProjection,
    batch: PlannedInspectorBatch,
    results: readonly NleStudioBatchObservationResult[],
    requestLocale: string,
    explicitItem: string | undefined,
  ) => Promise<void> | undefined;
  readonly frameRef: RefObject<number>;
  readonly playheadTimeRef: RefObject<ExactTemporalValue>;
  readonly setFrame: (value: number | ((previous: number) => number), exact?: ExactTemporalValue) => void;
  readonly editTimeRef: RefObject<(position: number) => ExactTemporalValue>;
  readonly navigationFrameRef: RefObject<number | undefined>;
  readonly sourceVisible: boolean;
  readonly showProgramme: () => void;
  readonly stopPlayback: () => void;
  readonly previewNodeOverridesRef: RefObject<(generation: string, overrides: readonly PictureNodeOverride[]) => boolean>;
  readonly onCancelTimelineInteraction: () => void;
  readonly onShelfChanged?: () => void;
  readonly onFailure: (message: string | undefined) => void;
};

/**
 * Owns the NLE Product Session projection lifecycle: SSE incremental sync, serialized edit queue,
 * draft coalescing, per-session Undo/Redo editor position stack, clipboard, and core
 * timeline/composition/process operation dispatch.
 */
export function useNleSessionSync({
  client,
  locale,
  connection,
  onSessionExpired,
  sessionRef,
  selection,
  selectionRef,
  transition,
  transitionRef,
  crossfade,
  crossfadeRef,
  selectedTrackRef,
  selectItems,
  setTransitionSelection,
  setCrossfadeSelection,
  setTrackSelection,
  refreshInspector,
  planInspectorBatch,
  applyInspectorBatch,
  frameRef,
  playheadTimeRef,
  setFrame,
  editTimeRef,
  navigationFrameRef,
  sourceVisible,
  showProgramme,
  stopPlayback,
  previewNodeOverridesRef,
  onCancelTimelineInteraction,
  onShelfChanged,
  onFailure,
}: NleSessionSyncOptions) {
  const onShelfChangedRef = useRef(onShelfChanged);
  onShelfChangedRef.current = onShelfChanged;
  const [session, setSession] = useState<NleStudioOpenProjection>();
  const [renderSegments, setRenderSegments] = useState<NleStudioRenderSegmentsProjection>();
  const [busy, setBusy] = useState(false);

  const observedLocale = useRef(locale);
  const history = useRef<{ undo: EditHistoryEntry[]; redo: EditHistoryEntry[] }>({ undo: [], redo: [] });
  const didEdit = useRef(false);
  const externalEdit = useRef(0);
  const editVersion = externalEdit.current;
  const work = useRef<Promise<void>>(Promise.resolve());
  const handledSessionChanges = useRef<Set<number>>(new Set());
  const handledRevisions = useRef<Set<string>>(new Set());
  const revisionOrderMap = useRef<Map<string, number>>(new Map());
  const revisionCounter = useRef(0);
  const editsInFlight = useRef(0);
  const busyRef = useRef(false);
  const clipboardToken = useRef<string | undefined>(undefined);
  const cancelInteractionRef = useRef(onCancelTimelineInteraction);
  cancelInteractionRef.current = onCancelTimelineInteraction;

  const recordRevision = useCallback((revision: string) => {
    if (revision.length === 0) return;
    if (revisionOrderMap.current.has(revision)) return;
    revisionCounter.current += 1;
    revisionOrderMap.current.set(revision, revisionCounter.current);
    while (revisionOrderMap.current.size > 256) {
      const oldest = revisionOrderMap.current.keys().next().value;
      if (oldest === undefined) break;
      revisionOrderMap.current.delete(oldest);
    }
  }, []);

  const revisionOrder = useCallback((revision: string): number => {
    return revisionOrderMap.current.get(revision) ?? 0;
  }, []);

  const timelineIndex = useMemo(() => session && createTimelineIndex(session.timeline), [session?.timeline]);

  const transitionCut = transition === undefined ? undefined : timelineIndex?.cuts.get(cutKey("transition", transition));
  const selectedTransition = transitionCut?.kind === "transition" ? transitionCut.source : undefined;
  const activeTransition = selectedTransition?.id;
  const fade = crossfade === undefined ? undefined : timelineIndex?.cuts.get(cutKey("crossfade", crossfade));
  const selectedCrossfade = fade?.kind === "crossfade" ? fade.source : undefined;
  const activeCrossfade = selectedCrossfade?.id;

  const draftClient = useRef<NleDraftClient>(undefined);
  draftClient.current ??= new NleDraftClient(
    client,
    () => sessionRef.current?.status.revision ?? "",
    preview => {
      const current = sessionRef.current;
      if (current === undefined) return;
      if (current.preview.state === "available" && preview.state === "available"
        && (current.preview.programme?.contentRevision ?? -1) > (preview.programme?.contentRevision ?? Infinity)) return;
      const next = { ...current, preview };
      sessionRef.current = next;
      setSession(next);
    },
    error => onFailure(error instanceof Error ? error.message : String(error)),
    (generation, overrides) => previewNodeOverridesRef.current(generation, overrides),
  );
  const drafts = draftClient.current;
  const sendCommand = useCallback((value: NleEditingSurfaceCommand) => drafts.commit(value), [drafts]);

  const reportPreview = useCallback((tier: NleStudioPreviewTier) => {
    void client.setPreviewTier(tier).then(preview => {
      const current = sessionRef.current;
      if (current === undefined) return;
      if (current.preview.state === "available" && preview.state === "available"
        && (current.preview.programme?.contentRevision ?? -1) > (preview.programme?.contentRevision ?? Infinity)) return;
      const next = { ...current, preview };
      sessionRef.current = next;
      setSession(next);
    }).catch(error => onFailure(error instanceof Error ? error.message : String(error)));
  }, [client, onFailure, sessionRef]);

  const storeSession = useCallback((next: NleStudioOpenProjection) => {
    recordRevision(next.status.revision);
    const visible = sessionRef.current?.preview;
    if (visible?.state === "available" && next.preview.state === "available"
      && (visible.programme?.contentRevision ?? -1) > (next.preview.programme?.contentRevision ?? Infinity)) {
      next = { ...next, preview: visible };
    }
    const previous = sessionRef.current?.timeline.scene;
    const timeline = next.timeline.scene;
    if (previous?.composition === timeline.composition) {
      const previousRate = previous.editRate.numerator / previous.editRate.denominator;
      const nextRate = timeline.editRate.numerator / timeline.editRate.denominator;
      const position = previousRate === nextRate ? frameRef.current : frameRef.current * nextRate / previousRate;
      const editMaximum = Math.max(timeline.programmeEndFrame, timeline.editEndFrame);
      const clamped = Math.min(editMaximum, position);
      if (clamped !== frameRef.current) {
        setFrame(clamped, clamped === position ? playheadTimeRef.current : studioPositionTime(clamped, timeline.editRate));
      }
    }
    if (next.status.history.undo === 0) history.current.undo = [];
    if (next.status.history.redo === 0) history.current.redo = [];
    sessionRef.current = next;
    setSession(next);
    if (selectionRef.current.length > 0) {
      const pruned = editableSelection(next.timeline.scene, selectionRef.current);
      if (pruned.length !== selectionRef.current.length) {
        selectItems(pruned);
      }
    }
  }, [frameRef, playheadTimeRef, recordRevision, selectItems, selectionRef, sessionRef, setFrame]);

  const enqueue = useCallback((operation: () => Promise<void>) => {
    const result = work.current.then(operation);
    work.current = result.catch((error: unknown) => {
      onFailure(error instanceof Error ? error.message : String(error));
    });
    return work.current;
  }, [onFailure]);

  const perform = useCallback(async (operation: () => Promise<void>, {
    gesture, afterGestures = false, pausePlayback = false,
  }: { readonly gesture?: "timeline" | "canvas" | "inspector"; readonly afterGestures?: boolean; readonly pausePlayback?: boolean } = {}) => {
    if (busyRef.current || (gesture === undefined && !afterGestures && editsInFlight.current > 0)) {
      onFailure(nleT("studio.busyEditing"));
      return;
    }
    if (gesture === undefined) {
      busyRef.current = true;
      setBusy(true);
    }
    editsInFlight.current += 1;
    onFailure(undefined);
    if (pausePlayback) stopPlayback();
    try {
      await enqueue(async () => {
        const position = (): EditPosition => ({
          at: playheadTimeRef.current,
          selection: selectionRef.current,
          transition: transitionRef.current,
          crossfade: crossfadeRef.current,
          selectedTrack: selectedTrackRef.current,
        });
        const before = position();
        didEdit.current = false;
        try {
          await operation();
        } finally {
          const edited = didEdit.current;
          didEdit.current = false;
          if (edited) {
            history.current.undo.push({ before, after: position() });
            history.current.redo = [];
          }
        }
      });
    } finally {
      editsInFlight.current -= 1;
      if (gesture === undefined) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [crossfadeRef, enqueue, onFailure, playheadTimeRef, selectedTrackRef, selectionRef, stopPlayback, transitionRef]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      void client.refreshSession().catch(() => undefined);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [client]);

  useEffect(() => {
    let active = true;
    let scheduled = false;
    let open = false;
    let fallbackSeq = 0;
    let latestStatusSeq = -1;
    let latestStatus: NleStudioOpenProjection["status"] | undefined;
    let pendingProject: { seq: number; revision: string; ownSession: boolean; invalidated: Set<NleStudioInvalidation> } | undefined;
    const pendingSession = new Map<number, readonly NleStudioInvalidation[]>();
    const pendingOther = new Set<NleStudioInvalidation>();
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      void enqueue(async () => {
        scheduled = false;
        if (!active) return;
        const projectUpdate = pendingProject;
        pendingProject = undefined;
        const invalidatedSet = new Set(pendingOther);
        pendingOther.clear();
        for (const [changeId, changeInvalidated] of pendingSession) {
          if (!handledSessionChanges.current.has(changeId)) {
            for (const projection of changeInvalidated) invalidatedSet.add(projection);
          }
        }
        pendingSession.clear();
        const status = latestStatus;
        latestStatus = undefined;
        latestStatusSeq = -1;
        const previous = sessionRef.current;
        const reread = open || previous === undefined;
        open = false;
        const alreadyHandledOwn = projectUpdate !== undefined
          && projectUpdate.ownSession
          && previous !== undefined
          && projectUpdate.revision === previous.status.revision
          && handledRevisions.current.has(projectUpdate.revision);
        if (projectUpdate !== undefined && !alreadyHandledOwn
          && (previous === undefined || projectUpdate.revision !== previous.status.revision)) {
          for (const projection of projectUpdate.invalidated) invalidatedSet.add(projection);
        }
        const invalidated = [...invalidatedSet];
        const effectiveStatus = status !== undefined
          && (previous === undefined || status.revision === previous.status.revision || !handledRevisions.current.has(status.revision))
          ? status : undefined;
        if (!reread && invalidated.length === 0) {
          if (effectiveStatus !== undefined && JSON.stringify(effectiveStatus) !== JSON.stringify(previous.status)) {
            storeSession({ ...previous, status: effectiveStatus });
          }
          return;
        }
        const requestLocale = getActiveLocale();
        const batchPlan = !reread && invalidated.includes("inspector") ? planInspectorBatch() : undefined;
        let projection: NleStudioOpenProjection;
        let extra: readonly NleStudioBatchObservationResult[] = [];
        if (reread) {
          projection = await client.readOpen();
        } else {
          const refreshed = await client.refreshOpenBatch(
            previous!,
            { ...(effectiveStatus === undefined ? {} : { status: effectiveStatus }), invalidated },
            batchPlan?.requests ?? [],
          );
          projection = refreshed.session;
          extra = refreshed.extra;
        }
        if (!active) return;
        if (previous === undefined && projection.status.draft !== undefined) {
          await drafts.discardUnclaimed(projection.status.draft.id);
          projection = await client.readOpen();
        }
        if (!active) return;
        if (previous !== undefined && projection.status.revision !== previous.status.revision) {
          cancelInteractionRef.current();
          externalEdit.current += 1;
        }
        storeSession(projection);
        if (reread) {
          void refreshInspector(projection);
        } else if (batchPlan !== undefined) {
          void applyInspectorBatch(projection, batchPlan, extra, requestLocale, undefined);
        }
      });
    };
    const disconnect = client.connectEvents({
      ready: () => { onFailure(undefined); open = true; schedule(); },
      change: event => {
        if (event.scope === "action") return;
        if (event.scope === "segment-cache") {
          setRenderSegments(event.segments);
          return;
        }
        if (event.scope === "product" && event.kind === "shelf.changed") {
          onShelfChangedRef.current?.();
          return;
        }
        if (event.kind === "draft.changed" && drafts.owns(event.draftId)) return;
        const seq = event.eventSeq ?? ++fallbackSeq;
        if (latestStatus === undefined || seq >= latestStatusSeq) {
          latestStatus = event.status;
          latestStatusSeq = seq;
        }
        if (event.scope === "product"
          && (event.kind === "project.transaction" || event.kind === "project.undo"
            || event.kind === "project.redo" || event.kind === "project.external")) {
          const rev = event.status.revision;
          const own = event.ownSession === true;
          if (pendingProject === undefined || seq > pendingProject.seq) {
            const merged = new Set(pendingProject?.invalidated ?? []);
            for (const projection of event.invalidated) merged.add(projection);
            pendingProject = {
              seq,
              revision: rev,
              ownSession: (pendingProject?.ownSession ?? true) && own,
              invalidated: merged,
            };
          } else {
            for (const projection of event.invalidated) pendingProject.invalidated.add(projection);
            if (!own) pendingProject.ownSession = false;
          }
        } else if (event.sessionChangeId !== undefined) {
          if (handledSessionChanges.current.has(event.sessionChangeId)) return;
          pendingSession.set(event.sessionChangeId, event.invalidated);
        } else {
          for (const projection of event.invalidated) pendingOther.add(projection);
        }
        schedule();
      },
      invalid: error => onFailure(error.message),
      ...(onSessionExpired === undefined ? {} : { sessionExpired: onSessionExpired }),
    });
    return () => { active = false; disconnect(); };
  }, [applyInspectorBatch, client, connection, drafts, enqueue, onFailure, onSessionExpired, planInspectorBatch, refreshInspector, sessionRef, storeSession]);

  useEffect(() => {
    if (observedLocale.current === locale) return;
    observedLocale.current = locale;
    void enqueue(async () => {
      const current = sessionRef.current;
      if (current === undefined || locale !== getActiveLocale()) return;
      const batchPlan = planInspectorBatch();
      const { session: projection, extra } = await client.refreshOpenBatch(
        current,
        { status: current.status, invalidated: ["timeline", "canvas", "catalog"] },
        batchPlan.requests,
      );
      if (locale !== getActiveLocale()) return;
      storeSession(projection);
      void applyInspectorBatch(projection, batchPlan, extra, locale, undefined);
    });
  }, [applyInspectorBatch, client, enqueue, locale, planInspectorBatch, sessionRef, storeSession]);

  const select = useCallback((ids: readonly string[]) => {
    const previous = selectionRef.current;
    const hadTransition = transitionRef.current !== undefined;
    const hadCrossfade = crossfadeRef.current !== undefined;
    const hadTrack = selectedTrackRef.current !== undefined;
    selectItems(ids);
    if (previous === selectionRef.current && !hadTransition && !hadCrossfade && !hadTrack) return;
    if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
  }, [selectedTrackRef, crossfadeRef, refreshInspector, selectItems, selectionRef, sessionRef, transitionRef]);

  const selectTransition = useCallback((id: string) => {
    showProgramme();
    if (transitionRef.current === id) return;
    selectItems([]);
    setTransitionSelection(id);
    if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
  }, [refreshInspector, selectItems, sessionRef, setTransitionSelection, showProgramme, transitionRef]);

  const selectCrossfade = useCallback((id: string) => {
    showProgramme();
    if (crossfadeRef.current === id) return;
    selectItems([]);
    setCrossfadeSelection(id);
  }, [crossfadeRef, selectItems, setCrossfadeSelection, showProgramme]);

  const selectTrack = useCallback((trackId: string) => {
    showProgramme();
    if (selectedTrackRef.current === trackId && selectionRef.current.length === 0 && transitionRef.current === undefined && crossfadeRef.current === undefined) {
      setTrackSelection(undefined);
      if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
      return;
    }
    selectItems([]);
    setTrackSelection(trackId);
    if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
  }, [selectedTrackRef, crossfadeRef, refreshInspector, selectItems, selectionRef, sessionRef, setTrackSelection, showProgramme, transitionRef]);

  const acceptReceipt = useCallback(async (receipt: NleStudioOperationReceipt, item?: string, {
    recordHistory = true, waitForInspector = false, preview,
  }: {
    readonly recordHistory?: boolean;
    readonly waitForInspector?: boolean;
    readonly preview?: NleStudioPreviewProjection;
  } = {}): Promise<NleStudioOpenProjection | undefined> => {
    const current = sessionRef.current;
    if (current === undefined) return undefined;
    const needsInspector = item !== undefined || receipt.invalidated.includes("inspector");
    const requestLocale = getActiveLocale();
    const batchPlan = needsInspector ? planInspectorBatch(item) : undefined;
    const { session: next, extra } = await client.refreshOpenBatch(
      current,
      receipt,
      batchPlan?.requests ?? [],
      preview === undefined ? {} : { preview },
    );
    if (recordHistory && receipt.projectChanged) didEdit.current = true;
    if (receipt.projectChanged) {
      handledRevisions.current.add(receipt.status.revision);
      while (handledRevisions.current.size > 64) {
        const oldest = handledRevisions.current.values().next().value;
        if (oldest === undefined) break;
        handledRevisions.current.delete(oldest);
      }
    }
    if (receipt.sessionChangeId !== undefined) {
      handledSessionChanges.current.add(receipt.sessionChangeId);
      while (handledSessionChanges.current.size > 64) {
        const oldest = handledSessionChanges.current.values().next().value;
        if (oldest === undefined) break;
        handledSessionChanges.current.delete(oldest);
      }
    }
    storeSession(next);
    if (item !== undefined) selectItems([item]);
    if (batchPlan !== undefined) {
      const fallback = applyInspectorBatch(next, batchPlan, extra, requestLocale, item);
      if (waitForInspector && fallback !== undefined) await fallback;
    }
    return next;
  }, [applyInspectorBatch, client, planInspectorBatch, selectItems, sessionRef, storeSession]);

  const command = useCallback((value: NleEditingSurfaceCommand) => perform(async () => {
    const { receipt, preview } = await sendCommand(value);
    await acceptReceipt(receipt, undefined, {
      ...(preview === undefined ? {} : { preview }),
      waitForInspector: value.kind === "inspector.edit" || value.kind === "inspector.list"
        || value.kind === "transition-inspector.edit" || value.kind === "track-inspector.edit"
        || value.kind === "audio-mix-inspector.edit",
    });
  }), [acceptReceipt, perform, sendCommand]);

  const removeSelection = useCallback(() => {
    if (session === undefined || timelineIndex === undefined) return;
    if (selectedTransition !== undefined) {
      if (timelineIndex.trackOf(selectedTransition.outgoing)?.locked) return;
    } else if (selectedCrossfade !== undefined) {
      if (timelineIndex.trackOf(selectedCrossfade.outgoing)?.locked) return;
    }
    const editableItems = timelineIndex.editable(selection).filter(id => timelineIndex.items.get(id)?.affordances.remove === true);
    if (activeTransition === undefined && activeCrossfade === undefined && editableItems.length === 0) return;
    void perform(async () => {
      const current = sessionRef.current;
      if (current === undefined) return;
      const context = {
        composition: current.timeline.scene.composition,
        expectedRevision: current.status.revision,
      };
      const receipt = await client.operate(activeTransition !== undefined
        ? { ...context, kind: "transition.remove", transition: activeTransition }
        : activeCrossfade !== undefined
          ? { ...context, kind: "crossfade.remove", crossfade: activeCrossfade }
          : { ...context, kind: "timeline.remove", items: editableItems });
      selectItems([]);
      await acceptReceipt(receipt);
    }, { pausePlayback: true });
  }, [acceptReceipt, activeCrossfade, activeTransition, client, perform, selectedCrossfade, selectedTransition, selection, selectItems, session, sessionRef, timelineIndex]);

  const editClipboard = useCallback((kind: "clipboard.copy" | "clipboard.cut" | "clipboard.paste", token?: string) => {
    if (sessionRef.current === undefined) return;
    void perform(async () => {
      const current = sessionRef.current;
      if (current === undefined) return;
      const target = {
        composition: current.timeline.scene.composition,
        expectedRevision: current.status.revision,
      };
      if (kind === "clipboard.paste") {
        const receipt = await client.operate({ ...target, kind, at: editTimeRef.current(frameRef.current) });
        const item = receipt.result?.item;
        await acceptReceipt(receipt, typeof item === "string" ? item : undefined);
      } else {
        const items = selectionRef.current;
        if (items.length === 0) return;
        await acceptReceipt(await client.operate({ ...target, kind, items }));
        clipboardToken.current = token;
        if (kind === "clipboard.cut") selectItems([]);
      }
    }, { pausePlayback: kind !== "clipboard.copy" });
  }, [acceptReceipt, client, editTimeRef, frameRef, perform, selectItems, selectionRef, sessionRef]);

  const selectedItems = useMemo(
    () => (timelineIndex === undefined ? [] : selection.flatMap(id => {
      const item = timelineIndex.items.get(id);
      return item === undefined ? [] : [item];
    })),
    [selection, timelineIndex],
  );
  const canCopy = selectedItems.length > 0 && selectedItems.every(item => item.affordances.copy);
  const canCut = selectedItems.length > 0 && selectedItems.every(item => item.affordances.remove);

  useClipClipboard({
    available: session !== undefined && !busy && sourceVisible,
    canCopy,
    canCut,
    copy: (token, cut) => editClipboard(cut ? "clipboard.cut" : "clipboard.copy", token),
    paste: token => {
      if (token === clipboardToken.current && (sessionRef.current?.clipboard.items ?? 0) > 0) editClipboard("clipboard.paste");
    },
  });

  const currentGestureTimeline = () => {
    const current = sessionRef.current;
    const scene = session?.timeline.scene;
    if (current === undefined || scene === undefined || editVersion !== externalEdit.current
      || current.timeline.scene.composition !== scene.composition
      || current.timeline.scene.editRate.numerator !== scene.editRate.numerator
      || current.timeline.scene.editRate.denominator !== scene.editRate.denominator) {
      throw new Error(nleT("studio.timelineChangedDuringDrag"));
    }
    return current;
  };

  const commitGestureEdit = (
    gesture: "timeline" | "inspector",
    submit: (current: NleStudioOpenProjection) => Promise<NleStudioOperationReceipt | { readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>,
  ) => new Promise<string | undefined>(settle => {
    void perform(async () => {
      const outcome = await submit(currentGestureTimeline());
      const { receipt, preview } = "receipt" in outcome ? outcome : { receipt: outcome, preview: undefined };
      await acceptReceipt(receipt, undefined, preview === undefined ? {} : { preview });
      settle(receipt.status.revision);
    }, { gesture, pausePlayback: gesture === "timeline" }).then(() => settle(undefined), () => settle(undefined));
  });

  const commitTimelineEdit = (
    submit: (current: NleStudioOpenProjection) => Promise<NleStudioOperationReceipt | { readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>,
  ) => commitGestureEdit("timeline", submit).then(() => undefined);

  const commitTimelineGesture = (operation: NleStudioOperation) => commitTimelineEdit(current =>
    client.operate({ ...operation, expectedRevision: current.status.revision }));

  const place = (
    operation: NleStudioOperation,
    afterGestures = false,
    run: (operation: () => Promise<void>, options?: { readonly afterGestures?: boolean }) => Promise<void> = perform,
  ) => run(async () => {
    const expectedRevision = afterGestures
      ? currentGestureTimeline().status.revision
      : (sessionRef.current?.status.revision ?? operation.expectedRevision);
    const receipt = await client.operate({ ...operation, expectedRevision });
    await acceptReceipt(receipt, typeof receipt.result?.item === "string" ? receipt.result.item : undefined);
    if ((operation.kind === "transition.materialize" || operation.kind === "transition.replace")
      && typeof receipt.result?.transition === "string") {
      selectTransition(receipt.result.transition);
    }
  }, { afterGestures });

  const operationContext = session === undefined
    ? undefined
    : { composition: session.timeline.scene.composition, expectedRevision: session.status.revision };

  const resizeTransition = (targetTransition: string, duration: ExactTemporalValue) => {
    if (operationContext === undefined) return Promise.resolve();
    return commitTimelineGesture({ ...operationContext, kind: "transition.update", transition: targetTransition, duration });
  };

  const addCrossfade = (outgoing: string, incoming: string) => {
    if (operationContext === undefined) return;
    void perform(async () => {
      const receipt = await client.operate({ ...operationContext, kind: "crossfade.add", items: [outgoing, incoming] });
      await acceptReceipt(receipt);
      if (typeof receipt.result?.crossfade === "string") selectCrossfade(receipt.result.crossfade);
    });
  };

  const resizeCrossfade = (id: string, duration: ExactTemporalValue) => {
    if (operationContext === undefined) return Promise.resolve();
    return commitTimelineGesture({ ...operationContext, kind: "crossfade.update", crossfade: id, duration });
  };

  const updateCrossfade = (id: string, patch: { readonly curve: NleAudioCrossfadeCurve }) => {
    if (operationContext === undefined) return;
    void perform(async () => {
      await acceptReceipt(await client.operate({ ...operationContext, kind: "crossfade.update", crossfade: id, ...patch }));
    });
  };

  const editProcess = (edit: NleStudioProcessEdit) => {
    if (operationContext === undefined) return;
    void perform(async () => {
      await acceptReceipt(await client.operate({ ...operationContext, ...edit }));
    });
  };

  const editTrackProcess = (edit: NleStudioProcessEdit) => {
    if (operationContext === undefined) return;
    void perform(async () => {
      await acceptReceipt(await client.operate({ ...operationContext, ...edit }), undefined, { waitForInspector: true });
    });
  };

  const editBusProcess = (edit: NleStudioProcessEdit) => {
    if (operationContext === undefined) return;
    void perform(async () => {
      await acceptReceipt(await client.operate({ ...operationContext, ...edit }), undefined, { waitForInspector: true });
    });
  };

  const navigate = (operation: NleStudioOperation) => {
    const activeComp = session?.timeline.scene.composition;
    void perform(async () => {
      showProgramme();
      const receipt = await client.operate(operation);
      const moved = receipt.result?.composition !== activeComp;
      navigationFrameRef.current = moved && operation.kind !== "composition.select" && typeof receipt.result?.frame === "number"
        ? receipt.result.frame : undefined;
      await acceptReceipt(receipt);
    }, { pausePlayback: true });
  };

  const openCreatedComposition = async (id: string, receipt: NleStudioOperationReceipt) => {
    const activeComp = session?.timeline.scene.composition;
    await acceptReceipt(receipt);
    if (activeComp !== undefined) {
      await acceptReceipt(await client.operate({
        kind: "composition.select",
        target: id,
        composition: activeComp,
        expectedRevision: receipt.status.revision,
      }));
    }
    showProgramme();
    selectItems([]);
    setFrame(0);
  };

  const canReplay = (direction: "undo" | "redo") =>
    (session?.status.history[direction] ?? 0) > 0;

  const replay = (direction: "undo" | "redo") => void perform(async () => {
    const stack = history.current[direction];
    const entry = stack.at(-1);
    const { revision } = sessionRef.current!.status;
    const { receipt } = await sendCommand({
      kind: direction === "undo" ? "project.undo" : "project.redo",
      expectedRevision: revision,
    });
    await acceptReceipt(receipt, undefined, { recordHistory: false });
    if (entry !== undefined) {
      stack.pop();
      history.current[direction === "undo" ? "redo" : "undo"].push(entry);
      const position = direction === "undo" ? entry.before : entry.after;
      const current = sessionRef.current!.timeline.scene;
      const editMaximum = Math.max(current.programmeEndFrame, current.editEndFrame);
      const target = Math.min(studioFramePosition(position.at, current.editRate), editMaximum);
      setFrame(target, target === editMaximum ? studioFrameTime(target, current.editRate) : position.at);
      const nextSelection = editableSelection(current, position.selection);
      selectItems(nextSelection);
      if (position.transition && current.transitions.some(value => value.id === position.transition)) {
        setTransitionSelection(position.transition);
      } else if (position.crossfade && current.crossfades.some(value => value.id === position.crossfade)) {
        setCrossfadeSelection(position.crossfade);
      } else if (nextSelection.length === 0 && position.selectedTrack
        && current.tracks.some(track => track.id === position.selectedTrack && track.kind !== "stack-close" && track.kind !== "space-close")) {
        setTrackSelection(position.selectedTrack);
      }
      if (sessionRef.current !== undefined) void refreshInspector(sessionRef.current);
    }
  }, { pausePlayback: true });

  const editGroup = (items: readonly string[], intent?: "link" | "unlink") => {
    if (operationContext === undefined || timelineIndex === undefined) return;
    const action = resolveGroupSelection(timelineIndex, items);
    if (action === undefined || action.disabled || (intent !== undefined && action.kind !== intent)) return;
    void place(action.kind === "unlink"
      ? { ...operationContext, kind: "group.unlink", group: action.id, items }
      : { ...operationContext, kind: "group.link", items });
  };

  const split = (items: readonly string[], position: number) => {
    if (operationContext === undefined) return Promise.resolve();
    return place({ ...operationContext, kind: "timeline.split", items, at: editTimeRef.current(position) });
  };

  return {
    session,
    timelineIndex,
    renderSegments,
    busy,
    busyRef,
    editsInFlight,
    externalEdit,
    editVersion,
    revisionOrder,
    drafts,
    sendCommand,
    selectedTransition,
    activeTransition,
    selectedCrossfade,
    activeCrossfade,
    reportPreview,
    storeSession,
    enqueue,
    perform,
    acceptReceipt,
    command,
    select,
    selectTransition,
    selectCrossfade,
    selectTrack,
    currentGestureTimeline,
    commitGestureEdit,
    commitTimelineEdit,
    commitTimelineGesture,
    place,
    removeSelection,
    resizeTransition,
    addCrossfade,
    resizeCrossfade,
    updateCrossfade,
    editProcess,
    editTrackProcess,
    editBusProcess,
    navigate,
    openCreatedComposition,
    canReplay,
    replay,
    editGroup,
    split,
  };
}
