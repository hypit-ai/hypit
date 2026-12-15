import type { MediaResource } from "@hypit/media";
import type { AudioMixdownStore, AudioProgram } from "@hypit/picture-program/audio";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND, selectCacheableSubtreeCandidates, type PictureProgram } from "@hypit/picture-program";
import type { PictureRenderForegroundPressure, PictureRenderSegmentArtifact, PictureRenderSegmentEvent, PictureRenderSegmentPriority, PictureRenderSegmentStore } from "@hypit/picture-program/video";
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

export type PlannedSegmentEnqueue =
  | {
    readonly kind: "sequential";
    readonly group: readonly NleRenderSegmentDescriptor[];
    readonly priority: PictureRenderSegmentPriority;
    readonly order: number;
    readonly rank: number;
  }
  | {
    readonly kind: "single";
    readonly segment: NleRenderSegmentDescriptor;
    readonly priority: PictureRenderSegmentPriority;
    readonly order: number;
    readonly rank: number;
  };

/**
 * Single-owner pure planner for idle prerender enqueue order and out-of-window cancellations.
 * Returns eligible jobs sorted strictly by `(rank, order)`: playhead first, then forward ascending,
 * then backward ascending so eager-pumping worker pools always claim playhead/forward slots first.
 */
export function planEligibleSegmentEnqueues(input: {
  readonly segments: readonly NleRenderSegmentDescriptor[];
  readonly playheadFrame: number;
  readonly fps: number;
  readonly cachedSignatures: { readonly has: (signature: string) => boolean };
  readonly runtimeHeavySignatures: { readonly has: (signature: string) => boolean };
}): {
  readonly enqueues: readonly PlannedSegmentEnqueue[];
  readonly cancelSignatures: readonly string[];
} {
  const { segments, playheadFrame, fps, cachedSignatures, runtimeHeavySignatures } = input;
  if (segments.length === 0) return { enqueues: [], cancelSignatures: [] };

  let playheadIdx = segments.findIndex(s => playheadFrame >= s.startFrame && playheadFrame < s.endFrameExclusive);
  if (playheadIdx < 0) playheadIdx = 0;

  // Bound automatic idle pre-rendering on very long timelines to a ±120s window around the playhead.
  const windowRadiusFrames = Math.round(120 * Math.max(1, fps));

  const priorityOf = (seg: NleRenderSegmentDescriptor): { readonly priority: PictureRenderSegmentPriority; readonly order: number; readonly rank: number } => {
    if (seg.index === playheadIdx) return { priority: "playhead", order: 0, rank: 0 };
    if (seg.index > playheadIdx) return { priority: "forward", order: seg.index - playheadIdx, rank: 1 };
    return { priority: "backward", order: playheadIdx - seg.index, rank: 2 };
  };

  const inWindow = (seg: NleRenderSegmentDescriptor): boolean => {
    const distFrames = playheadFrame < seg.startFrame
      ? seg.startFrame - playheadFrame
      : playheadFrame >= seg.endFrameExclusive
        ? playheadFrame - seg.endFrameExclusive
        : 0;
    return distFrames <= windowRadiusFrames;
  };

  const enqueues: PlannedSegmentEnqueue[] = [];
  const cancelSignatures: string[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    // Group consecutive sequential sub-segments sharing the same natural span into one
    // unbroken rollout job so stateful simulations never cold-start at slice boundaries.
    if (seg.hasSequential) {
      const group: NleRenderSegmentDescriptor[] = [seg];
      while (
        i + 1 < segments.length
        && segments[i + 1]!.hasSequential
        && segments[i + 1]!.spanKey === seg.spanKey
        && segments[i + 1]!.startFrame === group.at(-1)!.endFrameExclusive
      ) {
        i += 1;
        group.push(segments[i]!);
      }
      if (group.length > 1) {
        const hasUncached = group.some(entry => !cachedSignatures.has(entry.signature));
        const anyInWindow = group.some(inWindow);
        if (hasUncached && anyInWindow) {
          let best = priorityOf(group[0]!);
          for (const entry of group) {
            const cand = priorityOf(entry);
            if (cand.rank < best.rank || (cand.rank === best.rank && cand.order < best.order)) best = cand;
          }
          enqueues.push({ kind: "sequential", group, priority: best.priority, order: best.order, rank: best.rank });
        } else if (hasUncached) {
          cancelSignatures.push(group[0]!.signature);
        }
        continue;
      }
    }
    if (cachedSignatures.has(seg.signature)) continue;
    if (seg.kind !== "heavy" && !runtimeHeavySignatures.has(seg.signature)) continue;
    if (!inWindow(seg)) {
      cancelSignatures.push(seg.signature);
      continue;
    }
    const { priority, order, rank } = priorityOf(seg);
    enqueues.push({ kind: "single", segment: seg, priority, order, rank });
  }

  enqueues.sort((a, b) => a.rank - b.rank || a.order - b.order);
  return { enqueues, cancelSignatures };
}

type ActiveCompositionState = {
  readonly documentPath: string;
  readonly composition: string;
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
  readonly #published = new Map<string, NleStudioRenderSegmentsProjection>();
  readonly #cachedStates = new WeakMap<NleProject, Map<string, ActiveCompositionState>>();
  readonly #previousSignatures = new Map<string, readonly string[]>();
  readonly #artifacts = new Map<string, PictureRenderSegmentArtifact>();
  readonly #statusBySignature = new Map<string, NleStudioRenderSegmentStatus>();
  readonly #runtimeHeavy = new Set<string>();
  readonly #scheduledSubtrees = new Set<string>();
  readonly #planAbortByKey = new Map<string, AbortController>();
  readonly #planTimerByKey = new Map<string, ReturnType<typeof setTimeout>>();
  #prerenderEnabled = true;
  #targetTier: NleStudioPreviewTier = "full";
  #playheadFrame = 0;
  #activeKey: string | undefined;
  #activeAudio: { readonly composition: string; readonly program: AudioProgram } | undefined;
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

  /**
   * Synchronize the active composition's server-rendered audio program with the unified
   * idle-prerender coordinator. Starts background prewarm only when `idlePrerender` is enabled;
   * cancels idle-only background audio streams when disabled or when switching to silent/WebAudio.
   */
  syncAudioProgram(composition: string, program: AudioProgram | undefined): void {
    this.#activeAudio = program === undefined ? undefined : { composition, program };
    if (this.#audioStore === undefined) return;
    if (program === undefined || !this.#prerenderEnabled) {
      void this.#audioStore.cancelIdle(this.#scope).catch(() => undefined);
      return;
    }
    this.#audioStore.prewarm(this.#scope, program);
  }

  targetTier(): NleStudioPreviewTier {
    return this.#targetTier;
  }

  setPreviewQuality(preference: NleStudioPreviewPreference): void {
    const nextTier = resolvePrerenderTier(preference);
    if (this.#targetTier === nextTier) return;
    this.#targetTier = nextTier;
    const active = this.#activeKey === undefined ? undefined : this.#states.get(this.#activeKey);
    if (active === undefined) return;
    const comp = active.snapshot.compositions.find(entry => entry.id === active.composition);
    const canvas = comp === undefined
      ? { width: 1920, height: 1080 }
      : previewCanvasDimensions(comp.picture.canvas, nextTier);
    this.syncComposition({
      documentPath: active.documentPath,
      composition: active.composition,
      snapshot: active.snapshot,
      rate: active.rate,
      canvas,
      tier: nextTier,
    });
  }

  setPrerenderEnabled(enabled: boolean): void {
    if (this.#prerenderEnabled === enabled) return;
    this.#prerenderEnabled = enabled;
    if (!enabled) {
      this.#store?.cancelScope(this.#scope);
      void this.#audioStore?.cancelIdle(this.#scope).catch(() => undefined);
      this.#scheduledSubtrees.clear();
      for (const [signature, status] of [...this.#statusBySignature]) {
        if (status === "queued" || status === "rendering") {
          this.#statusBySignature.delete(signature);
        }
      }
      for (const state of this.#states.values()) {
        this.#publish(state.documentPath, state.composition, state);
      }
      return;
    }
    const active = this.#activeKey === undefined ? undefined : this.#states.get(this.#activeKey);
    if (active !== undefined) {
      this.#enqueueEligible(active);
      this.#publish(active.documentPath, active.composition, active);
    }
    if (this.#activeAudio !== undefined) {
      this.#audioStore?.prewarm(this.#scope, this.#activeAudio.program);
    }
  }

  subscribe(listener: PrerenderSegmentListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  setPlayheadFrame(playheadFrame: number): void {
    if (!Number.isFinite(playheadFrame)) return;
    this.#playheadFrame = Math.max(0, Math.floor(playheadFrame));
    if (this.#activeKey !== undefined) {
      const state = this.#states.get(this.#activeKey);
      if (state !== undefined) this.#reprioritizeQueue(state);
    }
  }

  setForegroundBusy(
    leaseId: string,
    busy: boolean,
    playheadFrame?: number,
    cooldownMs?: number,
    pressure?: PictureRenderForegroundPressure,
  ): void {
    if (playheadFrame !== undefined && Number.isFinite(playheadFrame)) {
      this.#playheadFrame = Math.max(0, Math.floor(playheadFrame));
    }
    this.#store?.setForegroundBusy(leaseId, busy, cooldownMs, pressure);
    if (!busy && this.#activeKey !== undefined) {
      const state = this.#states.get(this.#activeKey);
      if (state !== undefined) this.#reprioritizeQueue(state);
    }
  }

  releaseForegroundLease(leaseId: string): void {
    this.#store?.releaseForegroundLease(leaseId);
  }

  /**
   * Recompute the cut-aligned Lowered-IR SegmentPlan for a committed NLE snapshot.
   * Uses pure Set diffing (oldSigs - newSigs -> cancel; newSigs -> disk probe + idle queue).
   */
  syncComposition(input: {
    readonly documentPath: string;
    readonly composition: string;
    readonly snapshot: NleProject;
    readonly rate: TemporalRate;
    readonly canvas: { readonly width: number; readonly height: number };
    readonly tier?: NleStudioPreviewTier;
  }): void {
    const tier = input.tier ?? this.#targetTier;
    const key = `${input.documentPath}\u0000${input.composition}`;
    const canvasKey = `${tier}:${input.canvas.width}x${input.canvas.height}:${input.rate.numerator}/${input.rate.denominator}:standard`;
    this.#activeKey = key;

    const previous = this.#states.get(key);
    if (previous !== undefined && previous.snapshot === input.snapshot && previous.canvasKey === canvasKey) {
      return;
    }

    const existingTimer = this.#planTimerByKey.get(key);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.#planTimerByKey.delete(key);
    }
    this.#planAbortByKey.get(key)?.abort();
    this.#planAbortByKey.delete(key);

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
      if (signal.aborted) return;

      // Atomically commit probed disk hits + segment plan so observers never see a half-probed state.
      for (const [signature, hit] of probedHits) {
        this.#artifacts.set(signature, hit);
        this.#statusBySignature.set(signature, "clean");
      }
      this.#states.set(key, nextState);
      const priorSigs = this.#previousSignatures.get(key);
      this.#previousSignatures.set(key, nextState.plan.segments.map(seg => seg.signature));

      if (this.#store !== undefined && priorSigs !== undefined) {
        const activeSigs = new Set<string>();
        for (const st of this.#states.values()) {
          for (const seg of st.plan.segments) activeSigs.add(seg.signature);
        }
        for (const oldSig of priorSigs) {
          if (!activeSigs.has(oldSig)) {
            this.#store.cancel(this.#scope, oldSig);
          }
        }
      }

      this.#enqueueEligible(nextState);
      this.#publish(input.documentPath, input.composition, nextState);
    };

    const cachedState = this.#cachedStates.get(input.snapshot)?.get(`${key}\u0000${canvasKey}`);
    if (cachedState !== undefined) {
      const controller = new AbortController();
      this.#planAbortByKey.set(key, controller);
      void (async () => {
        try {
          await applyState(cachedState, controller.signal);
        } catch {
          // Ignore aborted disk probes.
        } finally {
          if (this.#planAbortByKey.get(key) === controller) {
            this.#planAbortByKey.delete(key);
          }
        }
      })();
      return;
    }

    if (previous !== undefined) {
      // Never serve an obsolete segment plan from an earlier snapshot while replanning.
      this.#states.delete(key);
      this.#publish(input.documentPath, input.composition, undefined);
    }

    const controller = new AbortController();
    this.#planAbortByKey.set(key, controller);

    const runPlan = () => {
      this.#planTimerByKey.delete(key);
      if (controller.signal.aborted) return;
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
            cache: this.#compilationCache,
          });
          if (controller.signal.aborted) return;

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
          if (this.#planAbortByKey.get(key) === controller) {
            this.#planAbortByKey.delete(key);
          }
        }
      })();
    };

    // Defer background segment planning briefly so foreground preview update.json renders first
    // and rapid edits/undos coalesce intermediate plans automatically.
    const timer = setTimeout(runPlan, segmentPlanDeferMs);
    timer.unref();
    this.#planTimerByKey.set(key, timer);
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
  ): NleStudioRenderSegmentsProjection {
    if (state === undefined) {
      return { composition, totalFrames: 0, revision, segments: [] };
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
        const location: NleStudioRenderSegmentEntry["location"] =
          resolvedArtifact.location?.kind === "client-opfs"
            ? {
                kind: "client-opfs",
                clientId: resolvedArtifact.location.clientId,
                opfsUrl: resolvedArtifact.resource.address,
              }
            : { kind: "host-disk" };
        return {
          index: seg.index,
          startFrame: seg.startFrame,
          endFrameExclusive: seg.endFrameExclusive,
          signature: resolvedArtifact.signature,
          kind: seg.kind,
          status: "clean",
          url: `api/programme-segments/${resolvedArtifact.signature}.mp4`,
          location,
        };
      }
      const tracked = this.#statusBySignature.get(seg.signature);
      const status: NleStudioRenderSegmentStatus = tracked !== undefined
        ? tracked
        : this.#needsBackgroundCache(seg) ? "dirty" : "light";
      const requiresSpanStart = seg.hasSequential
        && index > 0
        && state.plan.segments[index - 1]?.spanKey === seg.spanKey;
      const captureTicket = this.#store?.issueCaptureTicket?.({
        scope: this.#scope,
        signature: seg.signature,
        startFrame: seg.startFrame,
        endFrameExclusive: seg.endFrameExclusive,
        frameCount: seg.frameCount,
        width: state.plan.canvas.width,
        height: state.plan.canvas.height,
        frameRate: { numerator: state.plan.frameRate.numerator, denominator: state.plan.frameRate.denominator },
        quality: state.plan.quality,
        bitrate: state.plan.bitrate,
        colorSpace: state.plan.colorSpace,
        ...(requiresSpanStart ? { requiresSpanStart: true } : {}),
        ...(seg.hasSequential ? { spanKey: seg.spanKey } : {}),
      });
      return {
        index: seg.index,
        startFrame: seg.startFrame,
        endFrameExclusive: seg.endFrameExclusive,
        signature: seg.signature,
        kind: seg.kind,
        status,
        ...(captureTicket === undefined ? {} : { captureTicket }),
      };
    });
    return {
      composition,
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
  ): void {
    const key = `${documentPath}\u0000${composition}`;
    this.#revision += 1;
    this.#published.set(key, this.#buildProjection(state, composition, this.#revision));
    this.#scheduleNotify(key);
  }

  async segmentResource(signature: string): Promise<MediaResource | undefined> {
    const cached = this.#artifacts.get(signature);
    if (cached !== undefined) {
      if (cached.location?.kind !== "client-opfs") return cached.resource;
      const materialized = await this.#store?.materializeToHostDisk?.(this.#scope, signature);
      if (materialized !== undefined) {
        this.#artifacts.set(signature, materialized);
        for (const state of this.#states.values()) {
          if (state.satisfiedBySignatures.some(sigs => sigs.includes(signature))) {
            this.#publish(state.documentPath, state.composition, state);
          }
        }
        return materialized.resource;
      }
      // OPFS segment could not be materialized (evicted or client lost it):
      // remove the stale clean artifact and notify subscribers so UI does not stay stuck green.
      this.#artifacts.delete(signature);
      this.#statusBySignature.delete(signature);
      for (const state of this.#states.values()) {
        if (state.satisfiedBySignatures.some(sigs => sigs.includes(signature))) {
          this.#publish(state.documentPath, state.composition, state);
        }
      }
      return undefined;
    }
    if (this.#store === undefined) return undefined;
    let hit = await this.#store.lookup(this.#scope, signature);
    if (hit === undefined) return undefined;
    if (hit.location?.kind === "client-opfs") {
      hit = await this.#store.materializeToHostDisk?.(this.#scope, signature);
      if (hit === undefined) return undefined;
    }
    this.#artifacts.set(signature, hit);
    this.#statusBySignature.set(signature, "clean");
    for (const state of this.#states.values()) {
      if (state.plan.segments.some(seg => seg.signature === signature)) {
        this.#publish(state.documentPath, state.composition, state);
      }
    }
    return hit.resource;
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
        this.#enqueueOne(state, seg, "playhead", 0);
      }
      this.#publish(documentPath, composition, state);
    }
  }

  async clearCache(leaseId?: string, cooldownMs?: number): Promise<void> {
    if (leaseId !== undefined) this.#store?.setForegroundBusy(leaseId, false, cooldownMs);
    this.#artifacts.clear();
    this.#statusBySignature.clear();
    this.#runtimeHeavy.clear();
    this.#scheduledSubtrees.clear();
    await Promise.all([
      this.#store?.clearScope(this.#scope),
      this.#audioStore?.clearScope(this.#scope),
    ]);
    const active = this.#activeKey === undefined ? undefined : this.#states.get(this.#activeKey);
    if (active !== undefined) {
      this.#enqueueEligible(active);
    }
    if (this.#prerenderEnabled && this.#activeAudio !== undefined) {
      this.#audioStore?.prewarm(this.#scope, this.#activeAudio.program);
    }
    for (const state of this.#states.values()) {
      this.#publish(state.documentPath, state.composition, state);
    }
  }

  #needsBackgroundCache(seg: NleRenderSegmentDescriptor): boolean {
    return seg.kind === "heavy" || this.#runtimeHeavy.has(seg.signature);
  }

  #reprioritizeQueue(state: ActiveCompositionState): void {
    this.#enqueueEligible(state);
  }

  #isSatisfiedByCachedArtifact(state: ActiveCompositionState, targetSignature: string): boolean {
    const index = state.targetSignatureToIndex.get(targetSignature);
    if (index === undefined) return this.#artifacts.has(targetSignature);
    const sigs = state.satisfiedBySignatures[index];
    if (sigs === undefined) return this.#artifacts.has(targetSignature);
    return sigs.some(sig => this.#artifacts.has(sig));
  }

  #enqueueEligible(state: ActiveCompositionState): void {
    if (this.#store === undefined || !this.#prerenderEnabled) return;
    // On software-GPU hosts (WARP / SwiftShader), skip automatic idle background pre-rendering
    // so live interactive editing is not starved.
    if (this.#store.isSoftwareGpu?.() === true) return;
    const { enqueues, cancelSignatures } = planEligibleSegmentEnqueues({
      segments: state.plan.segments,
      playheadFrame: this.#playheadFrame,
      fps: state.rate.numerator / state.rate.denominator,
      cachedSignatures: { has: sig => this.#isSatisfiedByCachedArtifact(state, sig) },
      runtimeHeavySignatures: this.#runtimeHeavy,
    });
    for (const signature of cancelSignatures) {
      this.#store.cancel(this.#scope, signature);
    }
    for (const item of enqueues) {
      if (item.kind === "sequential") {
        this.#enqueueSequentialSpan(state, item.group, item.priority, item.order);
      } else {
        this.#enqueueOne(state, item.segment, item.priority, item.order);
      }
    }
  }

  /**
   * Schedule preemptible idle subtree pre-baking for high-value closed DAG boundaries
   * (`shared-signal`, `space-3d`, `temporal`, `sequential`, `shader`, `heavy-stack`) in `program`.
   * Returns the queued subtree signatures (bounded to 4 distinct subtrees per call).
   */
  enqueueSubtreeCandidates(
    program: PictureProgram,
    priority: PictureRenderSegmentPriority = "backward",
    baseOrder = 0,
  ): readonly string[] {
    if (this.#store?.enqueueSubtree === undefined || !this.#prerenderEnabled) return [];
    if (this.#store.isSoftwareGpu?.() === true) return [];
    const candidates = selectCacheableSubtreeCandidates(program).slice(0, 4);
    const queued: string[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i]!;
      if (this.#scheduledSubtrees.has(cand.subtreeSignature)) continue;
      this.#scheduledSubtrees.add(cand.subtreeSignature);
      queued.push(cand.subtreeSignature);
      void this.#store.enqueueSubtree({
        scope: this.#scope,
        subtreeSignature: cand.subtreeSignature,
        priority,
        order: baseOrder + i,
        compileSubtree: async signal => {
          signal.throwIfAborted();
          return { program, nodeId: cand.nodeId };
        },
      }).catch(() => {
        this.#scheduledSubtrees.delete(cand.subtreeSignature);
      });
    }
    return queued;
  }

  #enqueueSequentialSpan(
    state: ActiveCompositionState,
    group: readonly NleRenderSegmentDescriptor[],
    priority: PictureRenderSegmentPriority,
    order: number,
  ): void {
    if (this.#store === undefined || group.length === 0) return;
    const { plan, compilation } = state;
    const first = group[0]!;
    const last = group.at(-1)!;
    const totalFrames = last.endFrameExclusive - first.startFrame;
    const frames = Array.from({ length: totalFrames }, (_, idx) => first.startFrame + idx);
    const slices = group.map(seg => ({
      signature: seg.signature,
      startFrame: seg.startFrame - first.startFrame,
      frameCount: seg.frameCount,
    }));
    void this.#store.enqueue({
      scope: this.#scope,
      signature: first.signature,
      kind: "video",
      priority,
      order,
      width: plan.canvas.width,
      height: plan.canvas.height,
      frameCount: totalFrames,
      frameRate: { numerator: plan.frameRate.numerator, denominator: plan.frameRate.denominator },
      quality: plan.quality,
      bitrate: plan.bitrate,
      spanKey: first.spanKey,
      slices,
      compileProgram: async signal => {
        signal.throwIfAborted();
        const compiled = compilation.compilePicture({
          frameRate: plan.frameRate,
          frames,
          canvas: plan.canvas,
          quality: plan.quality,
        });
        this.enqueueSubtreeCandidates(compiled, priority, order);
        return compiled;
      },
    }).catch(() => undefined);
  }

  #enqueueOne(
    state: ActiveCompositionState,
    seg: NleRenderSegmentDescriptor,
    priority: PictureRenderSegmentPriority,
    order: number,
  ): void {
    if (this.#store === undefined) return;
    const { plan, compilation } = state;
    const frames = Array.from({ length: seg.frameCount }, (_, i) => seg.startFrame + i);
    void this.#store.enqueue({
      scope: this.#scope,
      signature: seg.signature,
      kind: seg.kind === "still" ? "still" : "video",
      priority,
      order,
      width: plan.canvas.width,
      height: plan.canvas.height,
      frameCount: seg.frameCount,
      frameRate: { numerator: plan.frameRate.numerator, denominator: plan.frameRate.denominator },
      quality: plan.quality,
      bitrate: plan.bitrate,
      spanKey: seg.spanKey,
      compileProgram: async signal => {
        signal.throwIfAborted();
        const compiled = compilation.compilePicture({
          frameRate: plan.frameRate,
          frames,
          canvas: plan.canvas,
          quality: plan.quality,
        });
        if (seg.kind === "heavy") {
          this.enqueueSubtreeCandidates(compiled, priority, order);
        }
        return compiled;
      },
    }).catch(() => undefined);
  }

  #onStoreEvent(event: PictureRenderSegmentEvent): void {
    if (event.scope !== this.#scope) return;
    if (event.status === "clean" && event.artifact !== undefined) {
      this.#artifacts.set(event.signature, event.artifact);
    } else if (event.status === "dirty" || event.status === "failed") {
      this.#artifacts.delete(event.signature);
    }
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
    for (const timer of this.#planTimerByKey.values()) clearTimeout(timer);
    this.#planTimerByKey.clear();
    for (const controller of this.#planAbortByKey.values()) controller.abort();
    this.#planAbortByKey.clear();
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
