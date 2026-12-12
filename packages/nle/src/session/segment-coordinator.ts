import type { MediaResource } from "@hypit/media";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND } from "@hypit/picture-program";
import type { HtmlRenderSegmentArtifact, HtmlRenderSegmentEvent, HtmlRenderSegmentPriority, HtmlRenderSegmentStore, MeasureHtmlPictures } from "@hypit/picture-program/video";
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

const coordinatorByProject = new WeakMap<ProjectHost, ProjectSegmentCoordinator>();

export type SegmentCoordinatorListener = (
  composition: string,
  projection: NleStudioRenderSegmentsProjection,
) => void;

type ActiveCompositionState = {
  readonly documentPath: string;
  readonly composition: string;
  readonly snapshot: NleProject;
  readonly rate: TemporalRate;
  readonly canvasKey: string;
  readonly compilation: PreparedNleCompilation;
  readonly plan: NleRenderSegmentPlan;
};

const segmentPlanDeferMs = 150;

/**
 * ProjectHost-scoped singleton coordinating cut-aligned Lowered-IR segment plans,
 * idle pre-rendering against ApplicationHost's LocalRenderRuntime, and out-of-band
 * segment status fan-out to all attached Product Sessions on the same project.
 */
export class ProjectSegmentCoordinator {
  readonly #host: ProjectHost;
  readonly #compilationCache: NleCompilationCache;
  readonly #store: HtmlRenderSegmentStore | undefined;
  readonly #scope: string;
  readonly #unsubscribeStore: (() => void) | undefined;
  readonly #listeners = new Set<SegmentCoordinatorListener>();

  readonly #states = new Map<string, ActiveCompositionState>();
  readonly #cachedStates = new WeakMap<NleProject, Map<string, ActiveCompositionState>>();
  readonly #previousSignatures = new Map<string, readonly string[]>();
  readonly #artifacts = new Map<string, HtmlRenderSegmentArtifact>();
  readonly #statusBySignature = new Map<string, NleStudioRenderSegmentStatus>();
  readonly #runtimeHeavy = new Set<string>();
  readonly #planAbortByKey = new Map<string, AbortController>();
  readonly #planTimerByKey = new Map<string, ReturnType<typeof setTimeout>>();
  #prerenderEnabled = true;
  #playheadFrame = 0;
  #activeKey: string | undefined;
  #revision = 0;
  #notifyTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #pendingNotifyCompositions = new Set<string>();

  constructor(
    host: ProjectHost,
    compilationCache: NleCompilationCache,
    store: HtmlRenderSegmentStore | undefined,
    scope?: string,
  ) {
    this.#host = host;
    this.#compilationCache = compilationCache;
    this.#store = store;
    this.#scope = scope ?? projectRenderCacheScope(host);
    this.#unsubscribeStore = store?.subscribe(event => this.#onStoreEvent(event));
  }

  get scope(): string {
    return this.#scope;
  }

  get store(): HtmlRenderSegmentStore | undefined {
    return this.#store;
  }

  get prerenderEnabled(): boolean {
    return this.#prerenderEnabled;
  }

  setPrerenderEnabled(enabled: boolean): void {
    if (this.#prerenderEnabled === enabled) return;
    this.#prerenderEnabled = enabled;
    if (!enabled) {
      this.#store?.cancelScope(this.#scope);
      for (const [signature, status] of [...this.#statusBySignature]) {
        if (status === "queued" || status === "rendering") {
          this.#statusBySignature.delete(signature);
        }
      }
      for (const state of this.#states.values()) {
        this.#scheduleNotify(state.composition);
      }
      return;
    }
    const active = this.#activeKey === undefined ? undefined : this.#states.get(this.#activeKey);
    if (active !== undefined) {
      this.#enqueueEligible(active);
      this.#scheduleNotify(active.composition);
    }
  }

  subscribe(listener: SegmentCoordinatorListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  setForegroundBusy(leaseId: string, busy: boolean, playheadFrame?: number, cooldownMs?: number): void {
    if (playheadFrame !== undefined && Number.isFinite(playheadFrame)) {
      this.#playheadFrame = Math.max(0, Math.floor(playheadFrame));
    }
    this.#store?.setForegroundBusy(leaseId, busy, cooldownMs);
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
    readonly measurePictures?: MeasureHtmlPictures;
  }): void {
    const key = `${input.documentPath}\u0000${input.composition}`;
    const canvasKey = `${input.rate.numerator}/${input.rate.denominator}\u0000${input.canvas.width}x${input.canvas.height}`;
    this.#activeKey = key;
    const pendingTimer = this.#planTimerByKey.get(key);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      this.#planTimerByKey.delete(key);
    }
    this.#planAbortByKey.get(key)?.abort();
    const previous = this.#states.get(key);
    if (previous !== undefined && previous.snapshot === input.snapshot && previous.canvasKey === canvasKey) {
      return;
    }

    const applyState = (nextState: ActiveCompositionState, signal?: AbortSignal): void => {
      this.#states.set(key, nextState);
      const priorSigs = this.#previousSignatures.get(key);
      this.#previousSignatures.set(key, nextState.plan.segments.map(seg => seg.signature));

      // Cancel obsolete queued/active jobs via pure Set difference.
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

      if (this.#store === undefined) {
        this.#enqueueEligible(nextState);
        this.#scheduleNotify(input.composition);
        return;
      }

      const candidates = nextState.plan.segments.filter(
        seg => !this.#artifacts.has(seg.signature) && (seg.kind !== "light" || this.#runtimeHeavy.has(seg.signature)),
      );
      if (candidates.length === 0) {
        this.#enqueueEligible(nextState);
        this.#scheduleNotify(input.composition);
        return;
      }

      void (async () => {
        try {
          const concurrency = Math.min(16, candidates.length);
          let cursor = 0;
          await Promise.all(Array.from({ length: concurrency }, async () => {
            while (!signal?.aborted) {
              const seg = candidates[cursor++];
              if (seg === undefined) break;
              const hit = await this.#store!.lookup(this.#scope, seg.signature);
              if (hit !== undefined && !signal?.aborted) {
                this.#artifacts.set(seg.signature, hit);
                this.#statusBySignature.set(seg.signature, "clean");
              }
            }
          }));
          if (signal?.aborted || this.#states.get(key) !== nextState) return;
          this.#enqueueEligible(nextState);
          this.#scheduleNotify(input.composition);
        } catch {
          // Ignore aborted disk probes.
        }
      })();
    };

    const cachedState = this.#cachedStates.get(input.snapshot)?.get(`${key}\u0000${canvasKey}`);
    if (cachedState !== undefined) {
      applyState(cachedState);
      return;
    }

    if (previous !== undefined) {
      // Never serve an obsolete segment plan from an earlier snapshot while replanning.
      this.#states.delete(key);
      this.#scheduleNotify(input.composition);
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
            measurePictures: input.measurePictures,
          });
          if (controller.signal.aborted) return;

          const plan = compilation.planSegments({
            composition: input.composition,
            frameRate: input.rate,
            canvas: { width: input.canvas.width, height: input.canvas.height, background: DEFAULT_PICTURE_OUTPUT_BACKGROUND },
            quality: "standard",
          });

          const nextState: ActiveCompositionState = {
            documentPath: input.documentPath,
            composition: input.composition,
            snapshot: input.snapshot,
            rate: input.rate,
            canvasKey,
            compilation,
            plan,
          };
          let bySnapshot = this.#cachedStates.get(input.snapshot);
          if (bySnapshot === undefined) {
            bySnapshot = new Map();
            this.#cachedStates.set(input.snapshot, bySnapshot);
          }
          bySnapshot.set(`${key}\u0000${canvasKey}`, nextState);
          applyState(nextState, controller.signal);
        } catch {
          // Ignore aborted or invalid intermediate snapshots during rapid edits.
        } finally {
          if (this.#planAbortByKey.get(key) === controller) {
            this.#planAbortByKey.delete(key);
          }
        }
      })();
    };

    // Defer background segment planning briefly so foreground preview update.json renders first without
    // main-thread contention and rapid edits/undos coalesce intermediate plans automatically.
    const timer = setTimeout(runPlan, segmentPlanDeferMs);
    timer.unref();
    this.#planTimerByKey.set(key, timer);
  }

  projection(documentPath: string, composition: string): NleStudioRenderSegmentsProjection {
    const state = this.#states.get(`${documentPath}\u0000${composition}`);
    if (state === undefined) {
      return { composition, totalFrames: 0, revision: this.#revision, segments: [] };
    }
    const entries: NleStudioRenderSegmentEntry[] = state.plan.segments.map(seg => {
      const artifact = this.#artifacts.get(seg.signature);
      if (artifact !== undefined) {
        return {
          index: seg.index,
          startFrame: seg.startFrame,
          endFrameExclusive: seg.endFrameExclusive,
          signature: seg.signature,
          kind: seg.kind,
          status: "clean",
          url: `api/programme-segments/${seg.signature}.mp4`,
        };
      }
      const tracked = this.#statusBySignature.get(seg.signature);
      const status: NleStudioRenderSegmentStatus = tracked !== undefined
        ? tracked
        : this.#needsBackgroundCache(seg) ? "dirty" : "light";
      return {
        index: seg.index,
        startFrame: seg.startFrame,
        endFrameExclusive: seg.endFrameExclusive,
        signature: seg.signature,
        kind: seg.kind,
        status,
      };
    });
    return {
      composition,
      totalFrames: state.plan.totalFrames,
      revision: this.#revision,
      segments: entries,
    };
  }

  async segmentResource(signature: string): Promise<MediaResource | undefined> {
    const cached = this.#artifacts.get(signature);
    if (cached !== undefined) return cached.resource;
    if (this.#store === undefined) return undefined;
    const hit = await this.#store.lookup(this.#scope, signature);
    if (hit === undefined) return undefined;
    this.#artifacts.set(signature, hit);
    this.#statusBySignature.set(signature, "clean");
    return hit.resource;
  }

  reportSlowFrame(documentPath: string, composition: string, frame: number, durationMs: number): void {
    const state = this.#states.get(`${documentPath}\u0000${composition}`);
    if (state === undefined) return;
    const fps = state.rate.numerator / state.rate.denominator;
    const budgetMs = 1000 / Math.max(1, fps);
    if (durationMs <= budgetMs * 0.7) return;
    const seg = state.plan.segments.find(s => frame >= s.startFrame && frame < s.endFrameExclusive);
    if (seg === undefined || this.#artifacts.has(seg.signature)) return;
    // Never auto-promote a long unfragmented plain video span into a background cache render on one slow frame.
    const maxPromotableFrames = Math.max(1, Math.round(fps * 12));
    if (seg.kind === "light" && seg.frameCount > maxPromotableFrames) return;
    if (!this.#runtimeHeavy.has(seg.signature)) {
      this.#runtimeHeavy.add(seg.signature);
      if (this.#prerenderEnabled) {
        this.#enqueueOne(state, seg, "playhead", 0);
      }
      this.#scheduleNotify(composition);
    }
  }

  async clearCache(leaseId?: string, cooldownMs = 1_200): Promise<void> {
    if (leaseId !== undefined) this.#store?.setForegroundBusy(leaseId, false, cooldownMs);
    this.#artifacts.clear();
    this.#statusBySignature.clear();
    this.#runtimeHeavy.clear();
    await this.#store?.clearScope(this.#scope);
    const active = this.#activeKey === undefined ? undefined : this.#states.get(this.#activeKey);
    if (active !== undefined) {
      this.#enqueueEligible(active);
    }
    for (const state of this.#states.values()) {
      this.#scheduleNotify(state.composition);
    }
  }

  #needsBackgroundCache(seg: NleRenderSegmentDescriptor): boolean {
    return seg.kind === "heavy" || this.#runtimeHeavy.has(seg.signature);
  }

  #reprioritizeQueue(state: ActiveCompositionState): void {
    this.#enqueueEligible(state);
  }

  #enqueueEligible(state: ActiveCompositionState): void {
    if (this.#store === undefined || !this.#prerenderEnabled) return;
    const segments = state.plan.segments;
    if (segments.length === 0) return;
    let playheadIdx = segments.findIndex(s => this.#playheadFrame >= s.startFrame && this.#playheadFrame < s.endFrameExclusive);
    if (playheadIdx < 0) playheadIdx = 0;

    // Bound automatic idle pre-rendering on very long timelines to a ±120s window around the playhead.
    const fps = Math.max(1, state.rate.numerator / state.rate.denominator);
    const windowRadiusFrames = Math.round(120 * fps);

    const priorityOf = (seg: NleRenderSegmentDescriptor): { readonly priority: HtmlRenderSegmentPriority; readonly order: number; readonly rank: number } => {
      if (seg.index === playheadIdx) return { priority: "playhead", order: 0, rank: 0 };
      if (seg.index > playheadIdx) return { priority: "forward", order: seg.index - playheadIdx, rank: 1 };
      return { priority: "backward", order: playheadIdx - seg.index, rank: 2 };
    };

    const inWindow = (seg: NleRenderSegmentDescriptor): boolean => {
      const distFrames = this.#playheadFrame < seg.startFrame
        ? seg.startFrame - this.#playheadFrame
        : this.#playheadFrame >= seg.endFrameExclusive
          ? this.#playheadFrame - seg.endFrameExclusive
          : 0;
      return distFrames <= windowRadiusFrames;
    };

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
          const hasUncached = group.some(entry => !this.#artifacts.has(entry.signature));
          const anyInWindow = group.some(inWindow);
          if (hasUncached && anyInWindow) {
            let best = priorityOf(group[0]!);
            for (const entry of group) {
              const cand = priorityOf(entry);
              if (cand.rank < best.rank || (cand.rank === best.rank && cand.order < best.order)) best = cand;
            }
            this.#enqueueSequentialSpan(state, group, best.priority, best.order);
          } else if (hasUncached) {
            this.#store.cancel(this.#scope, group[0]!.signature);
          }
          continue;
        }
      }
      if (this.#artifacts.has(seg.signature)) continue;
      if (!this.#needsBackgroundCache(seg)) continue;
      if (!inWindow(seg)) {
        this.#store.cancel(this.#scope, seg.signature);
        continue;
      }
      const { priority, order } = priorityOf(seg);
      this.#enqueueOne(state, seg, priority, order);
    }
  }

  #enqueueSequentialSpan(
    state: ActiveCompositionState,
    group: readonly NleRenderSegmentDescriptor[],
    priority: HtmlRenderSegmentPriority,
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
      spanKey: first.spanKey,
      slices,
      compileProgram: async signal => {
        signal.throwIfAborted();
        return compilation.compilePicture({
          frameRate: plan.frameRate,
          frames,
          canvas: plan.canvas,
        });
      },
    }).catch(() => undefined);
  }

  #enqueueOne(
    state: ActiveCompositionState,
    seg: NleRenderSegmentDescriptor,
    priority: HtmlRenderSegmentPriority,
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
      spanKey: seg.spanKey,
      compileProgram: async signal => {
        signal.throwIfAborted();
        return compilation.compilePicture({
          frameRate: plan.frameRate,
          frames,
          canvas: plan.canvas,
        });
      },
    }).catch(() => undefined);
  }

  #onStoreEvent(event: HtmlRenderSegmentEvent): void {
    if (event.scope !== this.#scope) return;
    if (event.status === "clean" && event.artifact !== undefined) {
      this.#artifacts.set(event.signature, event.artifact);
    }
    this.#statusBySignature.set(event.signature, event.status);
    for (const state of this.#states.values()) {
      if (state.plan.segments.some(seg => seg.signature === event.signature)) {
        this.#scheduleNotify(state.composition);
      }
    }
  }

  #scheduleNotify(composition: string): void {
    this.#revision += 1;
    this.#pendingNotifyCompositions.add(composition);
    if (this.#notifyTimer !== undefined) return;
    this.#notifyTimer = setTimeout(() => {
      this.#notifyTimer = undefined;
      const comps = [...this.#pendingNotifyCompositions];
      this.#pendingNotifyCompositions.clear();
      for (const comp of comps) {
        const state = [...this.#states.values()].find(s => s.composition === comp);
        const proj: NleStudioRenderSegmentsProjection = state === undefined
          ? { composition: comp, totalFrames: 0, revision: this.#revision, segments: [] }
          : this.projection(state.documentPath, comp);
        for (const listener of this.#listeners) {
          try { listener(comp, proj); } catch { /* Ignore subscriber failures. */ }
        }
      }
    }, 120).unref();
  }

  close(): void {
    this.#unsubscribeStore?.();
    if (this.#notifyTimer !== undefined) {
      clearTimeout(this.#notifyTimer);
      this.#notifyTimer = undefined;
    }
    for (const timer of this.#planTimerByKey.values()) clearTimeout(timer);
    this.#planTimerByKey.clear();
    for (const controller of this.#planAbortByKey.values()) controller.abort();
    this.#planAbortByKey.clear();
    this.#listeners.clear();
  }
}

export function sharedProjectSegmentCoordinator(
  host: ProjectHost,
  compilationCache: NleCompilationCache,
  store: HtmlRenderSegmentStore | undefined,
  scope?: string,
): ProjectSegmentCoordinator {
  let coordinator = coordinatorByProject.get(host);
  if (coordinator === undefined) {
    coordinator = new ProjectSegmentCoordinator(host, compilationCache, store, scope);
    coordinatorByProject.set(host, coordinator);
  }
  return coordinator;
}
