import type { MediaResource } from "@hypit/media";
import type { AudioMixdownStore, AudioProgram } from "@hypit/picture-program/audio";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import {
  groupPictureSegments,
  pictureSegmentJob,
  type PictureRenderSegmentArtifact,
  type PictureRenderSegmentEvent,
  type PictureRenderSegmentPriority,
  type PictureRenderSegmentStore,
} from "@hypit/picture-program/video";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import type { TemporalRate } from "@hypit/temporal/algebra";
import {
  NleCompilationCache,
  prepareNleCompilation,
  projectRenderCacheScope,
  type NleRenderSegmentDescriptor,
  type NleRenderSegmentPlan,
  type PreparedNleCompilation,
} from "../delivery/index.js";
import type { NleProject } from "../index.js";
import type {
  NleStudioRenderSegmentEntry,
  NleStudioRenderSegmentsProjection,
  NleStudioRenderSegmentStatus,
} from "./protocol.js";
import {
  previewCanvasDimensions,
  resolvePrerenderTier,
  satisfyingPrerenderTiers,
  type NleStudioPreviewPreference,
  type NleStudioPreviewTier,
} from "./programme-transport.js";

const coordinatorByProject = new WeakMap<ProjectHost, ProjectPrerenderCoordinator>();

export type PrerenderSegmentListener = (
  composition: string,
  projection: NleStudioRenderSegmentsProjection,
) => void;

export type ProjectPrerenderPreference = {
  readonly enabled: () => boolean;
  readonly previewQuality?: () => NleStudioPreviewPreference;
  readonly subscribe?: (listener: (enabled: boolean) => void) => () => void;
  readonly subscribePreviewQuality?: (listener: (preference: NleStudioPreviewPreference) => void) => () => void;
};

const segmentPlanDeferMs = 150;

export type PlannedSegmentEnqueue = {
  /** Segments rendered in one pass. */
  readonly group: readonly NleRenderSegmentDescriptor[];
  readonly priority: PictureRenderSegmentPriority;
  readonly order: number;
  readonly rank: number;
};

/**
 * Prerender order across the full timeline: the playhead first, then forward, then backward.
 * Disk space is limited separately by `LocalDiskCacheQuotaManager`.
 */
export function planEligibleSegmentEnqueues(input: {
  readonly segments: readonly NleRenderSegmentDescriptor[];
  readonly playheadFrame: number;
  /** Already stored, or failed with the same content. */
  readonly settled: (signature: string) => boolean;
  readonly runtimeHeavySignatures: { readonly has: (signature: string) => boolean };
}): readonly PlannedSegmentEnqueue[] {
  const { segments, playheadFrame, settled, runtimeHeavySignatures } = input;
  const playhead = Math.max(0, segments.findIndex(s => playheadFrame >= s.startFrame && playheadFrame < s.endFrameExclusive));
  const priorityOf = ({ index }: NleRenderSegmentDescriptor): Omit<PlannedSegmentEnqueue, "group"> =>
    index === playhead ? { priority: "playhead", order: 0, rank: 0 }
      : index > playhead ? { priority: "forward", order: index - playhead, rank: 1 }
        : { priority: "backward", order: playhead - index, rank: 2 };
  const first = (a: Omit<PlannedSegmentEnqueue, "group">, b: Omit<PlannedSegmentEnqueue, "group">) => a.rank - b.rank || a.order - b.order;
  return groupPictureSegments(segments)
    .filter(group => group.some(({ signature }) => !settled(signature))
      && (group.length > 1 || group[0]!.kind === "heavy" || runtimeHeavySignatures.has(group[0]!.signature)))
    .map(group => ({ group, ...group.map(priorityOf).sort(first)[0]! }))
    .sort(first);
}

type ActiveCompositionState = {
  readonly documentPath: string;
  readonly composition: string;
  readonly projectRevision?: string;
  readonly snapshot: NleProject;
  readonly rate: TemporalRate;
  readonly tier: NleStudioPreviewTier;
  readonly canvasKey: string;
  readonly compilation: PreparedNleCompilation;
  readonly plan: NleRenderSegmentPlan;
  /**
   * Per-segment ordered list of content-addressed signatures at tiers `>= tier` (highest resolution first).
   * A cached artifact at any signature in `satisfiedBySignatures[i]` marks segment `i` clean without
   * re-rendering at a lower resolution.
   */
  readonly satisfiedBySignatures: readonly (readonly string[])[];
  readonly targetSignatureToIndex: ReadonlyMap<string, number>;
};

/**
 * ProjectHost-scoped singleton coordinating cut-aligned video render segment plans,
 * idle pre-rendering for both video segments and server-rendered audio mixdowns against
 * ApplicationHost's LocalRenderRuntime, unified cache clearing, and out-of-band
 * segment status fan-out to all attached Product Sessions on the same project.
 */
export class ProjectPrerenderCoordinator {
  readonly #host: ProjectHost;
  readonly #compilationCache: NleCompilationCache;
  readonly #store: PictureRenderSegmentStore | undefined;
  readonly #audioStore: AudioMixdownStore | undefined;
  readonly #scope: string;
  readonly #unsubscribeStore: (() => void) | undefined;
  readonly #unsubscribeTopology: (() => void) | undefined;
  readonly #unsubscribePrerender: (() => void) | undefined;
  readonly #unsubscribePreviewQuality: (() => void) | undefined;
  readonly #listeners = new Set<PrerenderSegmentListener>();

  readonly #states = new Map<string, ActiveCompositionState>();
  readonly #latestProjectRevisions = new Map<string, string>();
  readonly #published = new Map<string, NleStudioRenderSegmentsProjection>();
  readonly #cachedStates = new WeakMap<NleProject, Map<string, ActiveCompositionState>>();
  readonly #activeSignatures = new Set<string>();
  readonly #artifacts = new Map<string, PictureRenderSegmentArtifact>();
  readonly #statusBySignature = new Map<string, NleStudioRenderSegmentStatus>();
  readonly #failures = new Map<string, string>();
  readonly #runtimeHeavy = new Set<string>();
  readonly #planAborts = new Map<string, AbortController>();
  readonly #planTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #viewports = new Map<string, {
    key: string;
    playheadFrame: number;
    audio?: { readonly composition: string; readonly program: AudioProgram };
    lastActiveAt: number;
  }>();
  #prerenderEnabled = true;
  #targetTier: NleStudioPreviewTier = "full";
  #revision = 0;
  #notifyTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #pendingNotifyKeys = new Set<string>();

  constructor(
    host: ProjectHost,
    compilationCache: NleCompilationCache,
    store: PictureRenderSegmentStore | undefined,
    scope?: string,
    prerender?: ProjectPrerenderPreference,
    audioStore?: AudioMixdownStore,
  ) {
    this.#host = host;
    this.#compilationCache = compilationCache;
    this.#store = store;
    this.#audioStore = audioStore;
    this.#scope = scope ?? projectRenderCacheScope(host);
    this.#prerenderEnabled = prerender?.enabled() ?? true;
    this.#targetTier = resolvePrerenderTier(prerender?.previewQuality?.() ?? "auto");
    this.#unsubscribeStore = store?.subscribe(event => this.#onStoreEvent(event));
    this.#unsubscribeTopology = store?.subscribeTopology?.(() => {
      if (this.#listeners.size > 0) {
        this.#enqueuePrimaryViewport();
      }
      for (const state of this.#states.values()) {
        this.#publish(state.documentPath, state.composition, state);
      }
    });
    if (prerender?.subscribe !== undefined) {
      const weak = new WeakRef(this);
      let unsubscribe: (() => void) | undefined;
      unsubscribe = prerender.subscribe((enabled) => {
        const target = weak.deref();
        if (target === undefined) {
          unsubscribe?.();
          return;
        }
        target.setPrerenderEnabled(enabled);
      });
      this.#unsubscribePrerender = unsubscribe;
    }
    if (prerender?.subscribePreviewQuality !== undefined) {
      const weak = new WeakRef(this);
      let unsubscribeQuality: (() => void) | undefined;
      unsubscribeQuality = prerender.subscribePreviewQuality((preference) => {
        const target = weak.deref();
        if (target === undefined) {
          unsubscribeQuality?.();
          return;
        }
        target.setPreviewQuality(preference);
      });
      this.#unsubscribePreviewQuality = unsubscribeQuality;
    }
  }

  get scope(): string {
    return this.#scope;
  }

  get store(): PictureRenderSegmentStore | undefined {
    return this.#store;
  }

  get audioStore(): AudioMixdownStore | undefined {
    return this.#audioStore;
  }

  get prerenderEnabled(): boolean {
    return this.#prerenderEnabled;
  }

  #primaryViewport() {
    let best: { key: string; playheadFrame: number; audio?: { readonly composition: string; readonly program: AudioProgram }; lastActiveAt: number } | undefined;
    for (const vp of this.#viewports.values()) {
      if (best === undefined || vp.lastActiveAt > best.lastActiveAt) best = vp;
    }
    return best;
  }

  #isKeyReferencedByAnyViewport(key: string): boolean {
    for (const vp of this.#viewports.values()) {
      if (vp.key === key) return true;
    }
    return false;
  }

  #playheadForKey(key: string): number {
    let best: { playheadFrame: number; lastActiveAt: number } | undefined;
    for (const vp of this.#viewports.values()) {
      if (vp.key === key && (best === undefined || vp.lastActiveAt > best.lastActiveAt)) {
        best = vp;
      }
    }
    return best?.playheadFrame ?? 0;
  }

  #enqueuePrimaryViewport(): void {
    const primary = this.#primaryViewport();
    if (primary === undefined) return;
    const state = this.#states.get(primary.key);
    if (state !== undefined) this.#enqueueEligible(state, primary.playheadFrame);
  }

  isActiveComposition(documentPath: string, composition: string): boolean {
    if (this.#viewports.size === 0) return true;
    return this.#isKeyReferencedByAnyViewport(`${documentPath}\u0000${composition}`);
  }

  releaseViewport(viewportId: string): void {
    const removed = this.#viewports.get(viewportId);
    if (removed === undefined) return;
    this.#viewports.delete(viewportId);
    if (!this.#isKeyReferencedByAnyViewport(removed.key)) {
      this.#cancelPendingPlan(removed.key);
    }
    this.#rebuildActiveSignatures();
    const primary = this.#primaryViewport();
    if (primary !== undefined) {
      const state = this.#states.get(primary.key);
      if (state !== undefined) this.#enqueueEligible(state, primary.playheadFrame);
      if (this.#prerenderEnabled && primary.audio !== undefined) {
        this.#audioStore?.prewarm(this.#scope, primary.audio.program);
      }
    } else {
      this.#cancelBackgroundWork();
    }
  }

  /**
   * Synchronize one viewport's server-rendered audio program with the idle-prerender coordinator.
   */
  syncAudioProgram(composition: string, program: AudioProgram | undefined, viewportId = "default"): void {
    const existing = this.#viewports.get(viewportId);
    if (existing !== undefined) {
      if (program === undefined) delete existing.audio;
      else existing.audio = { composition, program };
    }
    if (this.#audioStore === undefined) return;
    const primary = this.#primaryViewport();
    const audio = primary?.audio ?? (program === undefined ? undefined : { composition, program });
    if (audio === undefined || !this.#prerenderEnabled) {
      void this.#audioStore.cancelIdle(this.#scope).catch(() => undefined);
      return;
    }
    this.#audioStore.prewarm(this.#scope, audio.program);
  }

  targetTier(): NleStudioPreviewTier {
    return this.#targetTier;
  }

  setPreviewQuality(preference: NleStudioPreviewPreference): void {
    const nextTier = resolvePrerenderTier(preference);
    if (this.#targetTier === nextTier) return;
    this.#targetTier = nextTier;
    const syncedKeys = new Set<string>();
    for (const [viewportId, vp] of this.#viewports) {
      if (syncedKeys.has(vp.key)) continue;
      syncedKeys.add(vp.key);
      const active = this.#states.get(vp.key);
      if (active === undefined) continue;
      const comp = active.snapshot.compositions.find(entry => entry.id === active.composition);
      const canvas = comp === undefined
        ? { width: 1920, height: 1080 }
        : previewCanvasDimensions(comp.picture.canvas, nextTier);
      this.syncComposition({
        viewportId,
        documentPath: active.documentPath,
        composition: active.composition,
        ...(active.projectRevision === undefined ? {} : { projectRevision: active.projectRevision }),
        snapshot: active.snapshot,
        rate: active.rate,
        canvas,
        tier: nextTier,
      });
    }
  }

  #cancelPendingPlan(key?: string): void {
    if (key !== undefined) {
      const timer = this.#planTimers.get(key);
      if (timer !== undefined) { clearTimeout(timer); this.#planTimers.delete(key); }
      const abort = this.#planAborts.get(key);
      if (abort !== undefined) { abort.abort(); this.#planAborts.delete(key); }
      return;
    }
    for (const timer of this.#planTimers.values()) clearTimeout(timer);
    this.#planTimers.clear();
    for (const abort of this.#planAborts.values()) abort.abort();
    this.#planAborts.clear();
  }

  /**
   * Single cancellation authority for idle background work in this project scope.
   * Preserves already-clean cached artifacts while clearing pending/in-flight jobs.
   */
  #cancelBackgroundWork(options?: { readonly cancelPendingPlan?: boolean }): void {
    if (options?.cancelPendingPlan !== false) {
      this.#cancelPendingPlan();
    }
    this.#store?.cancelScope(this.#scope);
    void this.#audioStore?.cancelIdle(this.#scope).catch(() => undefined);
    this.#activeSignatures.clear();
    for (const [signature, status] of [...this.#statusBySignature]) {
      if (status === "queued" || status === "rendering") {
        this.#statusBySignature.delete(signature);
      }
    }
  }

  #rebuildActiveSignatures(): void {
    const nextSignatures = new Set<string>();
    const activeKeys = new Set<string>();
    for (const vp of this.#viewports.values()) activeKeys.add(vp.key);
    for (const key of activeKeys) {
      const state = this.#states.get(key);
      if (state === undefined) continue;
      for (const seg of state.plan.segments) {
        nextSignatures.add(seg.signature);
      }
    }
    for (const previous of this.#activeSignatures) {
      if (!nextSignatures.has(previous)) {
        this.#store?.cancel(this.#scope, previous);
        const status = this.#statusBySignature.get(previous);
        if (status === "queued" || status === "rendering") {
          this.#statusBySignature.delete(previous);
        }
      }
    }
    this.#activeSignatures.clear();
    for (const sig of nextSignatures) this.#activeSignatures.add(sig);
  }

  setPrerenderEnabled(enabled: boolean): void {
    if (this.#prerenderEnabled === enabled) return;
    this.#prerenderEnabled = enabled;
    if (!enabled) {
      this.#cancelBackgroundWork({ cancelPendingPlan: false });
      for (const state of this.#states.values()) {
        this.#publish(state.documentPath, state.composition, state);
      }
      return;
    }
    this.#rebuildActiveSignatures();
    this.#enqueuePrimaryViewport();
    const primary = this.#primaryViewport();
    if (primary !== undefined) {
      const active = this.#states.get(primary.key);
      if (active !== undefined) this.#publish(active.documentPath, active.composition, active);
      if (primary.audio !== undefined) {
        this.#audioStore?.prewarm(this.#scope, primary.audio.program);
      }
    }
  }

  subscribe(listener: PrerenderSegmentListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  setPlayheadFrame(playheadFrame: number, viewportId = "default"): void {
    if (!Number.isFinite(playheadFrame)) return;
    const frame = Math.max(0, Math.floor(playheadFrame));
    const existing = this.#viewports.get(viewportId);
    if (existing !== undefined) {
      existing.playheadFrame = frame;
      existing.lastActiveAt = Date.now();
      const state = this.#states.get(existing.key);
      if (state !== undefined) this.#reprioritizeQueue(state, frame);
    }
  }

  /**
   * Recompute the cut-aligned Lowered-IR SegmentPlan for a committed NLE snapshot.
   * Multiple viewports can view different compositions simultaneously without cancelling each other's cache work.
   */
  syncComposition(input: {
    readonly viewportId?: string;
    readonly documentPath: string;
    readonly composition: string;
    readonly projectRevision?: string;
    readonly snapshot: NleProject;
    readonly rate: TemporalRate;
    readonly canvas: { readonly width: number; readonly height: number };
    readonly tier?: NleStudioPreviewTier;
  }): void {
    const viewportId = input.viewportId ?? "default";
    const tier = input.tier ?? this.#targetTier;
    const key = `${input.documentPath}\u0000${input.composition}`;
    if (input.projectRevision !== undefined) {
      this.#latestProjectRevisions.set(key, input.projectRevision);
    }
    const effectiveRevision = input.projectRevision ?? this.#latestProjectRevisions.get(key);
    const canvasKey = `${tier}:${input.canvas.width}x${input.canvas.height}:${input.rate.numerator}/${input.rate.denominator}:standard`;
    const previousViewport = this.#viewports.get(viewportId);
    const previousKey = previousViewport?.key;
    const switchedComposition = previousKey !== undefined && previousKey !== key;

    this.#viewports.set(viewportId, {
      key,
      playheadFrame: switchedComposition ? 0 : (previousViewport?.playheadFrame ?? 0),
      ...(switchedComposition ? {} : (previousViewport?.audio === undefined ? {} : { audio: previousViewport.audio })),
      lastActiveAt: Date.now(),
    });

    if (switchedComposition && !this.#isKeyReferencedByAnyViewport(previousKey)) {
      this.#cancelPendingPlan(previousKey);
      this.#rebuildActiveSignatures();
      const previousActive = this.#states.get(previousKey);
      if (previousActive !== undefined) {
        this.#publish(previousActive.documentPath, previousActive.composition, previousActive);
      }
    }

    const previous = this.#states.get(key);
    if (previous !== undefined && previous.snapshot === input.snapshot && previous.canvasKey === canvasKey) {
      const revisionChanged = effectiveRevision !== undefined && previous.projectRevision !== effectiveRevision;
      const current = revisionChanged ? { ...previous, projectRevision: effectiveRevision } : previous;
      if (revisionChanged) this.#states.set(key, current);
      if (switchedComposition) {
        this.#rebuildActiveSignatures();
        this.#enqueueEligible(current, this.#playheadForKey(key));
        this.#publish(input.documentPath, input.composition, current, effectiveRevision, true);
      } else if (revisionChanged) {
        this.#publish(input.documentPath, input.composition, current, effectiveRevision, true);
      }
      return;
    }

    this.#cancelPendingPlan(key);

    if (previous !== undefined) {
      // Keep showing the last known states until the new plan is ready. Without a location they cannot be played.
      const shown = this.#published.get(key);
      this.#states.delete(key);
      this.#publish(input.documentPath, input.composition, undefined, effectiveRevision, true, shown);
    }

    const applyState = async (nextState: ActiveCompositionState, signal: AbortSignal): Promise<void> => {
      const probedHits = new Map<string, PictureRenderSegmentArtifact>();
      if (this.#store !== undefined) {
        const candidates: { readonly seg: NleRenderSegmentDescriptor; readonly sigs: readonly string[] }[] = [];
        for (let i = 0; i < nextState.plan.segments.length; i += 1) {
          const seg = nextState.plan.segments[i]!;
          const sigs = nextState.satisfiedBySignatures[i] ?? [seg.signature];
          if (sigs.some(sig => this.#artifacts.has(sig))) continue;
          candidates.push({ seg, sigs });
        }
        if (candidates.length > 0) {
          const concurrency = Math.min(16, candidates.length);
          let cursor = 0;
          await Promise.all(Array.from({ length: concurrency }, async () => {
            while (!signal.aborted) {
              const entry = candidates[cursor++];
              if (entry === undefined) break;
              for (const sig of entry.sigs) {
                if (signal.aborted) return;
                const hit = await this.#store!.lookup(this.#scope, sig);
                if (hit !== undefined && !signal.aborted) {
                  probedHits.set(sig, hit);
                  break;
                }
              }
            }
          }));
        }
      }
      if (signal.aborted || !this.#isKeyReferencedByAnyViewport(key)) return;

      // Atomically commit probed disk hits + segment plan so observers never see a half-probed state.
      for (const [signature, hit] of probedHits) {
        this.#artifacts.set(signature, hit);
        this.#statusBySignature.set(signature, "clean");
      }
      const latestRevision = this.#latestProjectRevisions.get(key);
      const committedState = latestRevision !== undefined && latestRevision !== nextState.projectRevision
        ? { ...nextState, projectRevision: latestRevision }
        : nextState;
      this.#states.set(key, committedState);
      this.#rebuildActiveSignatures();
      this.#enqueueEligible(committedState, this.#playheadForKey(key));
      this.#publish(input.documentPath, input.composition, committedState);
    };

    const cachedState = this.#cachedStates.get(input.snapshot)?.get(`${key}\u0000${canvasKey}`);
    if (cachedState !== undefined) {
      const stateForRevision = effectiveRevision === undefined || cachedState.projectRevision === effectiveRevision
        ? cachedState
        : { ...cachedState, projectRevision: effectiveRevision };
      const controller = new AbortController();
      this.#planAborts.set(key, controller);
      void (async () => {
        try {
          await applyState(stateForRevision, controller.signal);
        } catch {
          // Ignore aborted disk probes.
        } finally {
          if (this.#planAborts.get(key) === controller) {
            this.#planAborts.delete(key);
          }
        }
      })();
      return;
    }

    const controller = new AbortController();
    this.#planAborts.set(key, controller);

    const runPlan = () => {
      if (this.#planTimers.get(key) !== undefined) this.#planTimers.delete(key);
      if (controller.signal.aborted || !this.#isKeyReferencedByAnyViewport(key)) return;
      void (async () => {
        try {
          const compilation = await prepareNleCompilation({
            host: this.#host,
            document: input.documentPath,
            snapshot: input.snapshot,
            composition: input.composition,
            signal: controller.signal,
            fileReads: new ProjectFileReads(this.#host.files),
            pictureOnly: true,
            includeWarnings: false,
            cache: this.#compilationCache,
          });
          if (controller.signal.aborted || !this.#isKeyReferencedByAnyViewport(key)) return;

          const plan = compilation.planSegments({
            composition: input.composition,
            frameRate: input.rate,
            canvas: { width: input.canvas.width, height: input.canvas.height, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
            quality: "standard",
          });

          const comp = input.snapshot.compositions.find(entry => entry.id === input.composition);
          const higherPlans: NleRenderSegmentPlan[] = [];
          if (comp !== undefined) {
            for (const higherTier of satisfyingPrerenderTiers(tier)) {
              if (higherTier === tier) continue;
              const higherDims = previewCanvasDimensions(comp.picture.canvas, higherTier);
              if (higherDims.width === plan.canvas.width && higherDims.height === plan.canvas.height) continue;
              higherPlans.push(compilation.planSegments({
                composition: input.composition,
                frameRate: input.rate,
                canvas: { width: higherDims.width, height: higherDims.height, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
                quality: "standard",
              }));
            }
          }
          const targetSignatureToIndex = new Map<string, number>();
          const satisfiedBySignatures: readonly (readonly string[])[] = plan.segments.map((seg, index) => {
            targetSignatureToIndex.set(seg.signature, index);
            const sigs: string[] = [];
            for (const higherPlan of higherPlans) {
              const matched = higherPlan.segments[index];
              if (
                matched !== undefined
                && matched.startFrame === seg.startFrame
                && matched.endFrameExclusive === seg.endFrameExclusive
                && !sigs.includes(matched.signature)
              ) {
                sigs.push(matched.signature);
              }
            }
            if (!sigs.includes(seg.signature)) sigs.push(seg.signature);
            return sigs;
          });

          const nextState: ActiveCompositionState = {
            documentPath: input.documentPath,
            composition: input.composition,
            ...(input.projectRevision === undefined ? {} : { projectRevision: input.projectRevision }),
            snapshot: input.snapshot,
            rate: input.rate,
            tier,
            canvasKey,
            compilation,
            plan,
            satisfiedBySignatures,
            targetSignatureToIndex,
          };
          let bySnapshot = this.#cachedStates.get(input.snapshot);
          if (bySnapshot === undefined) {
            bySnapshot = new Map();
            this.#cachedStates.set(input.snapshot, bySnapshot);
          }
          bySnapshot.set(`${key}\u0000${canvasKey}`, nextState);
          await applyState(nextState, controller.signal);
        } catch {
          // Ignore aborted or invalid intermediate snapshots during rapid edits.
        } finally {
          if (this.#planAborts.get(key) === controller) {
            this.#planAborts.delete(key);
          }
        }
      })();
    };

    // Defer background segment planning briefly so foreground preview update.json renders first
    // and rapid edits/undos coalesce intermediate plans automatically.
    const timer = setTimeout(runPlan, segmentPlanDeferMs);
    timer.unref();
    this.#planTimers.set(key, timer);
  }

  updateProjectRevision(documentPath: string, composition: string, projectRevision: string): void {
    const key = `${documentPath}\u0000${composition}`;
    this.#latestProjectRevisions.set(key, projectRevision);
    const existing = this.#states.get(key);
    if (existing === undefined || existing.projectRevision === projectRevision) return;
    const updated: ActiveCompositionState = { ...existing, projectRevision };
    this.#states.set(key, updated);
    this.#publish(documentPath, composition, updated, projectRevision, true);
  }

  projection(documentPath: string, composition: string): NleStudioRenderSegmentsProjection {
    const published = this.#published.get(`${documentPath}\u0000${composition}`);
    if (published !== undefined) return published;
    return { composition, totalFrames: 0, revision: this.#revision, segments: [] };
  }

  #buildProjection(
    state: ActiveCompositionState | undefined,
    composition: string,
    revision: number,
    projectRevision?: string,
    shown?: NleStudioRenderSegmentsProjection,
  ): NleStudioRenderSegmentsProjection {
    const resolvedRevision = state?.projectRevision ?? projectRevision;
    if (state === undefined) {
      return {
        composition,
        ...(resolvedRevision === undefined ? {} : { projectRevision: resolvedRevision }),
        totalFrames: shown?.totalFrames ?? 0,
        revision,
        segments: shown?.segments.map(({ location: _location, ...segment }) => segment) ?? [],
      };
    }
    const entries: NleStudioRenderSegmentEntry[] = state.plan.segments.map((seg, index) => {
      const sigs = state.satisfiedBySignatures[index] ?? [seg.signature];
      let resolvedArtifact: PictureRenderSegmentArtifact | undefined;
      for (const candidateSig of sigs) {
        const hit = this.#artifacts.get(candidateSig);
        if (hit !== undefined) {
          resolvedArtifact = hit;
          break;
        }
      }
      if (resolvedArtifact !== undefined) {
        const location: NonNullable<NleStudioRenderSegmentEntry["location"]> = resolvedArtifact.location.kind === "client-opfs"
          ? {
              kind: "client-opfs",
              browserIds: this.#store?.browsersStoring(this.#scope, resolvedArtifact.signature) ?? [],
              opfsKey: resolvedArtifact.location.opfsKey,
            }
          : { kind: "host-disk", url: `api/programme-segments/${resolvedArtifact.signature}.mp4` };
        return {
          index: seg.index,
          startFrame: seg.startFrame,
          endFrameExclusive: seg.endFrameExclusive,
          signature: resolvedArtifact.signature,
          kind: seg.kind,
          status: "clean",
          location,
        };
      }
      const tracked = this.#statusBySignature.get(seg.signature);
      const status: NleStudioRenderSegmentStatus = tracked !== undefined
        ? tracked
        : this.#needsBackgroundCache(seg) ? "dirty" : "light";
      const diagnostic = this.#failures.get(seg.signature);
      return {
        index: seg.index,
        startFrame: seg.startFrame,
        endFrameExclusive: seg.endFrameExclusive,
        signature: seg.signature,
        kind: seg.kind,
        status,
        ...(status === "failed" && diagnostic !== undefined ? { diagnostic } : {}),
      };
    });
    return {
      composition,
      ...(resolvedRevision === undefined ? {} : { projectRevision: resolvedRevision }),
      totalFrames: state.plan.totalFrames,
      revision,
      tier: state.tier,
      width: state.plan.canvas.width,
      height: state.plan.canvas.height,
      bitrate: state.plan.bitrate,
      segments: entries,
    };
  }

  #publish(
    documentPath: string,
    composition: string,
    state: ActiveCompositionState | undefined,
    projectRevision?: string,
    immediate = false,
    shown?: NleStudioRenderSegmentsProjection,
  ): void {
    const key = `${documentPath}\u0000${composition}`;
    this.#revision += 1;
    const projection = this.#buildProjection(state, composition, this.#revision, projectRevision, shown);
    this.#published.set(key, projection);
    if (immediate) {
      this.#pendingNotifyKeys.delete(key);
      for (const listener of this.#listeners) {
        try { listener(projection.composition, projection); } catch { /* Ignore subscriber failures. */ }
      }
      return;
    }
    this.#scheduleNotify(key);
  }

  /** The stored file of one segment on Host disk. A remote browser plays its segments from its own storage. */
  async segmentResource(signature: string): Promise<MediaResource | undefined> {
    const hit = await this.#store?.lookup(this.#scope, signature);
    return hit?.location.kind === "host-disk" ? hit.resource : undefined;
  }

  /** A player could not read a stored segment: discard it, so it is rendered again. */
  async reportBrokenSegment(signature: string): Promise<void> {
    await this.#store?.invalidate(this.#scope, signature);
    this.#enqueuePrimaryViewport();
  }

  reportSlowFrame(documentPath: string, composition: string, frame: number, durationMs: number): void {
    const state = this.#states.get(`${documentPath}\u0000${composition}`);
    if (state === undefined) return;
    const fps = state.rate.numerator / state.rate.denominator;
    const budgetMs = 1000 / Math.max(1, fps);
    if (durationMs <= budgetMs * 0.7) return;
    const seg = state.plan.segments.find(s => frame >= s.startFrame && frame < s.endFrameExclusive);
    if (seg === undefined || this.#isSatisfiedByCachedArtifact(state, seg.signature)) return;
    // Never auto-promote a long unfragmented plain video span into a background cache render on one slow frame.
    const maxPromotableFrames = Math.max(1, Math.round(fps * 12));
    if (seg.kind === "light" && seg.frameCount > maxPromotableFrames) return;
    if (!this.#runtimeHeavy.has(seg.signature)) {
      this.#runtimeHeavy.add(seg.signature);
      if (this.#prerenderEnabled && this.#store?.isSoftwareGpu?.() !== true) {
        this.#enqueue(state, { group: [seg], priority: "playhead", order: 0 });
      }
      this.#publish(documentPath, composition, state);
    }
  }

  async clearCache(): Promise<void> {
    this.#artifacts.clear();
    this.#statusBySignature.clear();
    this.#failures.clear();
    this.#runtimeHeavy.clear();
    await Promise.all([
      this.#store?.clearScope(this.#scope),
      this.#audioStore?.clearScope(this.#scope),
    ]);
    this.#enqueuePrimaryViewport();
    const primary = this.#primaryViewport();
    if (this.#prerenderEnabled && primary?.audio !== undefined) {
      this.#audioStore?.prewarm(this.#scope, primary.audio.program);
    }
    for (const state of this.#states.values()) {
      this.#publish(state.documentPath, state.composition, state);
    }
  }

  #needsBackgroundCache(seg: NleRenderSegmentDescriptor): boolean {
    return seg.kind === "heavy" || this.#runtimeHeavy.has(seg.signature);
  }

  #reprioritizeQueue(state: ActiveCompositionState, playheadFrame: number): void {
    this.#enqueueEligible(state, playheadFrame);
  }

  #isSatisfiedByCachedArtifact(state: ActiveCompositionState, targetSignature: string): boolean {
    const index = state.targetSignatureToIndex.get(targetSignature);
    if (index === undefined) return this.#artifacts.has(targetSignature);
    const sigs = state.satisfiedBySignatures[index];
    if (sigs === undefined) return this.#artifacts.has(targetSignature);
    return sigs.some(sig => this.#artifacts.has(sig));
  }

  #enqueueEligible(state: ActiveCompositionState, playheadFrame = this.#playheadForKey(`${state.documentPath}\u0000${state.composition}`)): void {
    if (this.#store === undefined || !this.#prerenderEnabled) return;
    // On software-GPU hosts (WARP / SwiftShader), skip automatic idle background pre-rendering
    // so live interactive editing is not starved.
    if (this.#store.isSoftwareGpu?.() === true) return;
    for (const item of planEligibleSegmentEnqueues({
      segments: state.plan.segments,
      playheadFrame,
      settled: signature => this.#failures.has(signature) || this.#isSatisfiedByCachedArtifact(state, signature),
      runtimeHeavySignatures: this.#runtimeHeavy,
    })) this.#enqueue(state, item);
  }

  #enqueue({ plan, compilation }: ActiveCompositionState, item: Omit<PlannedSegmentEnqueue, "rank">): void {
    const { canvas, frameRate, quality, bitrate } = plan;
    void this.#store?.enqueue({
      ...pictureSegmentJob(item.group, {
        scope: this.#scope, width: canvas.width, height: canvas.height, frameRate, quality, bitrate,
      }, async frames => compilation.compilePicture({
        frameRate, frames: compilation.expandTemporalFrames(frameRate, frames), canvas, quality,
      })),
      priority: item.priority,
      order: item.order,
    }).catch(() => undefined);
  }

  #onStoreEvent(event: PictureRenderSegmentEvent): void {
    if (event.scope !== this.#scope) return;
    if (event.status === "clean" && event.artifact !== undefined) {
      this.#artifacts.set(event.signature, event.artifact);
    } else if (event.status === "dirty" || event.status === "failed") {
      this.#artifacts.delete(event.signature);
    }
    if (event.status === "failed") this.#failures.set(event.signature, event.diagnostic ?? "The segment could not be rendered.");
    else this.#failures.delete(event.signature);
    this.#statusBySignature.set(event.signature, event.status);
    for (const state of this.#states.values()) {
      if (state.satisfiedBySignatures.some(sigs => sigs.includes(event.signature))) {
        this.#publish(state.documentPath, state.composition, state);
      }
    }
  }

  #scheduleNotify(key: string): void {
    this.#pendingNotifyKeys.add(key);
    if (this.#notifyTimer !== undefined) return;
    this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = undefined;
      const keys = [...this.#pendingNotifyKeys];
      this.#pendingNotifyKeys.clear();
      for (const k of keys) {
        const proj = this.#published.get(k);
        if (proj === undefined) continue;
        for (const listener of this.#listeners) {
          try { listener(proj.composition, proj); } catch { /* Ignore subscriber failures. */ }
        }
      }
    }, 120).unref();
  }

  close(): void {
    this.#unsubscribeStore?.();
    this.#unsubscribeTopology?.();
    this.#unsubscribePrerender?.();
    this.#unsubscribePreviewQuality?.();
    if (this.#notifyTimer !== undefined) {
      clearTimeout(this.#notifyTimer);
      this.#notifyTimer = undefined;
    }
    this.#cancelPendingPlan();
    this.#latestProjectRevisions.clear();
    this.#pendingNotifyKeys.clear();
    this.#published.clear();
    this.#listeners.clear();
  }
}

export function sharedProjectPrerenderCoordinator(
  host: ProjectHost,
  compilationCache: NleCompilationCache,
  store: PictureRenderSegmentStore | undefined,
  scope?: string,
  prerender?: ProjectPrerenderPreference,
  audioStore?: AudioMixdownStore,
): ProjectPrerenderCoordinator {
  let coordinator = coordinatorByProject.get(host);
  if (
    coordinator === undefined
    || (coordinator.store === undefined && store !== undefined)
    || (coordinator.audioStore === undefined && audioStore !== undefined)
  ) {
    coordinator?.close();
    coordinator = new ProjectPrerenderCoordinator(host, compilationCache, store, scope, prerender, audioStore);
    coordinatorByProject.set(host, coordinator);
  }
  return coordinator;
}
