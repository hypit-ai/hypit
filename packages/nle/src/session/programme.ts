import { createHash, randomUUID } from "node:crypto";
import type { AudioMixdownStore } from "@hypit/picture-program/audio";
import {
  PictureProgramMaterializer,
  diffPictureProgramState,
  replacePictureProgramState,
  type PictureNodeOverride,
  type PictureProgram,
  type PictureProgramState,
} from "@hypit/picture-program";
import type { PictureFrameExecutor, PictureRenderSegmentStore } from "@hypit/picture-program/video";
import type { MediaProxyProfile, MediaResource } from "@hypit/media";
import type { LocalMediaToolchainOptions } from "@hypit/render-local/media";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { exactTemporalFrameCount, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import {
  flattenNlePictureTracks,
  indexNleProject,
  nleCompositionDuration,
  type NleProject,
} from "../index.js";
import type { NleDraftEdit } from "../surface/index.js";
import {
  NleCompilationCache,
  prepareNleCompilation,
  type NleTransitionPictureEdgeRoom,
  type PreparedNleCompilation,
} from "../delivery/index.js";
import {
  programmePictureFrames,
  programmePictureWindowLimit,
  type NleStudioPreviewTier,
} from "./programme-transport.js";
import {
  sharedProjectPrerenderCoordinator,
  type ProjectPrerenderCoordinator,
  type ProjectPrerenderPreference,
} from "./prerender-coordinator.js";
import type {
  NleStudioProgrammeProjection,
  NleStudioProgrammeStateResponse,
  NleStudioTransitionPictureEdgeRoom,
  NleStudioTransitionPictureRoom,
} from "./protocol.js";
import {
  ProgrammeAudioPlanner,
  type ProgrammeAudioBufferResult,
  type ProgrammeAudioPlan,
  type ProgrammeWebAudioCue,
  type SharedAudioEntry,
} from "./programme-audio-planner.js";
import {
  buildProgrammePresentation,
  evaluateLiveOverridesForWindow,
  prepareWindowProgram,
  previewCanvas,
  previewCanvasExtent,
  previewMediaProfile,
  resolveWindowRenditions,
  type PictureWindow,
  type ProgrammeEntry,
  type ResolvedRenditions,
  type TemporalDemandSpan,
} from "./programme-window-compiler.js";
import { studioFramePosition } from "./timeline-time.js";

export { previewCanvas, previewCanvasExtent, previewMediaProfile };
export type { ProgrammeAudioBufferResult, ProgrammeAudioPlan, ProgrammeWebAudioCue };

const compilationCachesByProject = new WeakMap<ProjectHost, NleCompilationCache>();

function sharedCompilationCache(host: ProjectHost): NleCompilationCache {
  let cache = compilationCachesByProject.get(host);
  if (cache === undefined) {
    cache = new NleCompilationCache();
    compilationCachesByProject.set(host, cache);
  }
  return cache;
}

export type NleStudioProgrammePrerenderOptions = {
  readonly store?: PictureRenderSegmentStore;
  readonly audioStore?: AudioMixdownStore;
  readonly scope?: string;
  readonly prerender?: ProjectPrerenderPreference;
  readonly onRefreshDocument?: () => void;
};

const programmeRecentLimit = 8;
const programmeRecentDraftLimit = 8;

/**
 * One Studio session's Picture state coordinator and stateless preview diff provider.
 *
 * Delegates window-scoped PictureProgram compilation/renditions/live-overrides to
 * `programme-window-compiler.ts` and audio planning/WAV slicing to `programme-audio-planner.ts`.
 * `GET /api/programme/:generation/update.json` computes pure diffs against client-supplied
 * `(base, window)` from the bounded LRU cache and falls back to `replacePictureProgramState`
 * whenever the baseline has been evicted, eliminating server-side installation handshakes.
 */
export class NleStudioProgramme {
  #current: ProgrammeEntry | undefined;
  readonly #recent = new Map<string, ProgrammeEntry>();
  #active: ProgrammeEntry | undefined;
  #latestServed: { readonly programme: ProgrammeEntry; readonly window: PictureWindow } | undefined;
  readonly #resources = new Map<string, { resource: MediaResource; owners: Set<PictureWindow | SharedAudioEntry> }>();
  #revision = 0;
  readonly #viewportId = randomUUID();
  readonly #compilationCache: NleCompilationCache;
  readonly #observedTemporalDemand = new Map<string, TemporalDemandSpan>();
  readonly segments: ProjectPrerenderCoordinator;
  readonly #audioPlanner: ProgrammeAudioPlanner;
  readonly #onRefreshDocument: (() => void) | undefined;
  #materializer = new PictureProgramMaterializer();
  #fileCheck: ReturnType<typeof setTimeout> | undefined;
  readonly #retiring = new Set<Promise<unknown>>();

  constructor(
    readonly host: ProjectHost,
    readonly documentPath: string,
    readonly executor: PictureFrameExecutor,
    readonly mediaTools?: LocalMediaToolchainOptions,
    readonly onInputsChanged?: () => void,
    readonly onProxyReady?: () => void,
    prerenderOptions?: NleStudioProgrammePrerenderOptions,
  ) {
    this.#onRefreshDocument = prerenderOptions?.onRefreshDocument;
    this.#compilationCache = sharedCompilationCache(host);
    this.segments = sharedProjectPrerenderCoordinator(
      host,
      this.#compilationCache,
      prerenderOptions?.store,
      prerenderOptions?.scope,
      prerenderOptions?.prerender,
      prerenderOptions?.audioStore,
    );
    this.#audioPlanner = new ProgrammeAudioPlanner({
      host,
      documentPath,
      viewportId: this.#viewportId,
      segments: this.segments,
      ...(mediaTools === undefined ? {} : { mediaTools }),
      leaseResource: (owner, resource) => this.#leaseAudioResource(owner, resource),
      releaseOwnerResources: (owner) => this.#releaseOwnerResources(owner),
      trackRetiring: (promise) => this.#trackRetiring(promise),
    });
    this.#unsubscribeProxies = host.assets.proxies?.subscribe(change => {
      this.#scheduleProxyRefresh(change.reference, change.profile);
    });
  }

  get viewportId(): string {
    return this.#viewportId;
  }

  get compilationCache(): NleCompilationCache {
    return this.#compilationCache;
  }

  #proxyRefresh: ReturnType<typeof setTimeout> | undefined;
  readonly #proxyChanges = new Map<string, {
    readonly reference: { readonly path: string };
    readonly profile: MediaProxyProfile;
  }>();

  /** Coalesce finished proxies into one low-priority re-read of the Media the current compilation uses. */
  #scheduleProxyRefresh(reference: { readonly path: string }, profile: MediaProxyProfile): void {
    this.#proxyChanges.set(`${reference.path}\u0000${profile.id}`, { reference, profile });
    if (this.#proxyRefresh !== undefined) return;
    this.#proxyRefresh = setTimeout(() => {
      this.#proxyRefresh = undefined;
      const changes = [...this.#proxyChanges.values()];
      this.#proxyChanges.clear();
      this.#refreshProxies(changes);
    }, 400);
    this.#proxyRefresh.unref();
  }

  #refreshProxies(changes: readonly {
    readonly reference: { readonly path: string };
    readonly profile: MediaProxyProfile;
  }[]): void {
    const value = this.#current;
    const proxies = this.host.assets.proxies;
    if (value === undefined || proxies === undefined) return;
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition);
    if (composition === undefined) return;
    const expectedProfile = previewMediaProfile(composition.picture.canvas);
    let changed = false;
    for (const change of changes) {
      if (change.profile.id !== expectedProfile.id
        || change.profile.maxWidth !== expectedProfile.maxWidth
        || change.profile.maxHeight !== expectedProfile.maxHeight
        || change.profile.maxGopFrames !== expectedProfile.maxGopFrames) continue;
      if (!value.usedMedia.has(change.reference.path)) continue;
      const observation = proxies.observe(change.reference, change.profile);
      if (observation.state !== "ready") continue;
      if (value.resolvedMedia.get(change.reference.path) === observation.media.resource.address) continue;
      changed = true;
    }
    if (!changed) return;
    this.#proxyGeneration += 1;
    (this.onProxyReady ?? this.onInputsChanged)?.();
  }

  #proxyGeneration = 0;
  readonly #unsubscribeProxies: (() => void) | undefined;

  /** Bumped whenever a preview proxy becomes readable, so video samplers can upgrade renditions in-place. */
  get proxyGeneration(): number {
    return this.#proxyGeneration;
  }

  #trackRetiring(promise: Promise<unknown>): void {
    this.#retiring.add(promise);
    void promise.finally(() => this.#retiring.delete(promise)).catch(() => undefined);
  }

  #releaseOwnerResources(owner: PictureWindow | SharedAudioEntry): void {
    for (const [key, entry] of this.#resources) {
      entry.owners.delete(owner);
      if (entry.owners.size === 0) this.#resources.delete(key);
    }
  }

  #leaseResource(window: PictureWindow, resource: MediaResource): string {
    if (resource.address.startsWith("hypit-opfs://")) return resource.address;
    const version = this.host.files.resourceVersion(resource.address);
    if (version === undefined) throw new Error(`Preview resource is unavailable: ${resource.address}.`);
    const key = createHash("sha256").update(JSON.stringify([resource, version])).digest("hex");
    const entry = this.#resources.get(key) ?? { resource, owners: new Set<PictureWindow | SharedAudioEntry>() };
    entry.owners.add(window);
    this.#resources.set(key, entry);
    return `../../programme-assets/${key}`;
  }

  #leaseAudioResource(owner: SharedAudioEntry, resource: MediaResource): string {
    const version = this.host.files.resourceVersion(resource.address);
    if (version === undefined) throw new Error(`Preview audio resource is unavailable: ${resource.address}.`);
    const key = createHash("sha256").update(JSON.stringify([resource, version])).digest("hex");
    const entry = this.#resources.get(key) ?? { resource, owners: new Set<PictureWindow | SharedAudioEntry>() };
    entry.owners.add(owner);
    this.#resources.set(key, entry);
    return `../../programme-assets/${key}`;
  }

  #remember(value: ProgrammeEntry | undefined): void {
    if (value === undefined) return;
    const id = value.projection.generation;
    this.#recent.delete(id);
    this.#recent.set(id, value);
    const isDraft = value.projection.draft !== undefined;
    const limit = isDraft ? programmeRecentDraftLimit : programmeRecentLimit;
    let count = 0;
    for (const entry of this.#recent.values()) {
      if ((entry.projection.draft !== undefined) === isDraft) count += 1;
    }
    while (count > limit) {
      const oldest = [...this.#recent.values()].find(candidate =>
        (candidate.projection.draft !== undefined) === isDraft
        && candidate !== this.#current
        && candidate !== this.#active
        && candidate !== this.#latestServed?.programme,
      );
      if (oldest === undefined) break;
      this.#recent.delete(oldest.projection.generation);
      this.#retire(oldest);
      count -= 1;
    }
  }

  invalidateAudio(): void {
    this.#audioPlanner.invalidate();
  }

  select(
    key: string,
    composition: string,
    snapshot: NleProject,
    rate: TemporalRate,
    revision: string,
    draft?: import("@hypit/nle/surface").NleDraftProjection,
    tier: NleStudioPreviewTier = "full",
  ): NleStudioProgrammeProjection {
    const syncSegments = () => {
      if (draft !== undefined) return;
      const comp = snapshot.compositions.find(entry => entry.id === composition);
      const targetTier = this.segments.targetTier();
      const canvas = comp === undefined ? { width: 1920, height: 1080 } : previewCanvas(comp.picture.canvas, targetTier);
      this.segments.syncComposition({
        viewportId: this.#viewportId,
        documentPath: this.documentPath,
        composition,
        projectRevision: revision,
        snapshot,
        rate,
        canvas: { width: canvas.width, height: canvas.height },
        tier: targetTier,
      });
    };
    const refreshMetadata = (entry: ProgrammeEntry, bumpRevision: boolean): NleStudioProgrammeProjection => {
      if (bumpRevision) entry.revision = ++this.#revision;
      if (bumpRevision || entry.tier !== tier || entry.projection.proxyGeneration !== this.#proxyGeneration
        || entry.projection.revision !== revision) {
        entry.tier = tier;
        entry.projection = {
          ...entry.projection,
          revision,
          tier,
          proxyGeneration: this.#proxyGeneration,
          contentRevision: bumpRevision ? entry.revision : ++this.#revision,
        };
      }
      return entry.projection;
    };
    if (this.#current?.key === key && !this.#current.inputsChanged) {
      if (this.#current.files.isCurrent()) {
        const revisionChanged = this.#current.projection.revision !== revision;
        const projection = refreshMetadata(this.#current, false);
        if (revisionChanged && draft === undefined) {
          this.segments.updateProjectRevision(this.documentPath, composition, revision);
        }
        return projection;
      }
      this.#current.inputsChanged = true;
      this.onInputsChanged?.();
    }
    this.#stopFileCheck();
    const cached = draft === undefined ? [...this.#recent.values()].find(candidate =>
      candidate.key === key && candidate.projection.draft === undefined
      && !candidate.inputsChanged
      && !candidate.controller.signal.aborted
      && candidate.files.isCurrent()) : undefined;
    if (cached !== undefined) this.#recent.delete(cached.projection.generation);
    this.#remember(this.#current);
    if (cached !== undefined) {
      this.#current = cached;
      const projection = refreshMetadata(cached, true);
      syncSegments();
      this.#watchInputs(cached);
      return projection;
    }
    const generation = randomUUID();
    const projection: NleStudioProgrammeProjection = {
      generation,
      composition,
      revision,
      contentRevision: ++this.#revision,
      tier,
      proxyGeneration: this.#proxyGeneration,
      ...(draft === undefined ? {} : { draft }),
      document: `api/programme/${generation}/state.json`,
    };
    const nextProgramme: ProgrammeEntry = {
      key,
      revision: this.#revision,
      projection,
      snapshot,
      rate,
      tier,
      controller: new AbortController(),
      files: new ProjectFileReads(this.host.files),
      windows: new Map(),
      usedMedia: new Set(indexNleProject(snapshot).assetPaths()),
      resolvedMedia: new Map(),
    };
    this.#current = nextProgramme;
    syncSegments();
    this.#watchInputs(nextProgramme);
    return projection;
  }

  clear(): void {
    this.#stopFileCheck();
    this.#materializer = new PictureProgramMaterializer();
    this.invalidateAudio();
    const retiring = new Set([this.#current, ...this.#recent.values(), this.#active, this.#latestServed?.programme]);
    this.#latestServed = undefined;
    this.#recent.clear();
    this.#current = undefined;
    this.#active = undefined;
    for (const value of retiring) this.#retire(value);
    this.#resources.clear();
  }

  async close(): Promise<void> {
    this.#unsubscribeProxies?.();
    if (this.#proxyRefresh !== undefined) {
      clearTimeout(this.#proxyRefresh);
      this.#proxyRefresh = undefined;
    }
    this.#proxyChanges.clear();
    this.segments.releaseViewport(this.#viewportId);
    this.clear();
    await Promise.allSettled(this.#retiring);
  }

  #retire(value: ProgrammeEntry | undefined): void {
    if (value === undefined || value === this.#current || value === this.#active
      || value === this.#latestServed?.programme) return;
    this.#recent.delete(value.projection.generation);
    value.controller.abort();
    const closed = (async () => {
      await Promise.allSettled([value.compilation]);
      await Promise.all([...value.windows.values()].map(window => this.#closeWindow(window)));
    })();
    this.#trackRetiring(closed);
  }

  activate(generation: string): void {
    const next = this.#findOptional(generation);
    if (next === undefined || next.revision <= (this.#active?.revision ?? 0)) return;
    const previousActive = this.#active;
    this.#active = next;
    if (previousActive !== undefined && previousActive !== next) {
      this.#remember(previousActive);
    }
  }

  #findOptional(generation: string): ProgrammeEntry | undefined {
    if (!generation) return undefined;
    return [this.#current, this.#active, this.#latestServed?.programme].find(entry => entry?.projection.generation === generation)
      ?? this.#recent.get(generation);
  }

  #find(generation: string): ProgrammeEntry {
    const value = this.#findOptional(generation);
    if (value === undefined) throw new Error("Studio Programme preview is no longer available.");
    return value;
  }

  #stopFileCheck(): void {
    if (this.#fileCheck !== undefined) clearTimeout(this.#fileCheck);
    this.#fileCheck = undefined;
  }

  #watchInputs(value: ProgrammeEntry): void {
    if (this.#current !== value || value.controller.signal.aborted
      || (this.onInputsChanged === undefined && this.#onRefreshDocument === undefined)
      || this.#fileCheck !== undefined) return;
    this.#fileCheck = setTimeout(() => {
      this.#fileCheck = undefined;
      if (this.#current !== value) return;
      this.#onRefreshDocument?.();
      if (value.files.isCurrent()) this.#watchInputs(value);
      else {
        value.inputsChanged = true;
        this.onInputsChanged?.();
      }
    }, 1000);
    this.#fileCheck.unref();
  }

  #compile(value: ProgrammeEntry): Promise<PreparedNleCompilation> {
    if (value.compilation !== undefined) return value.compilation;
    const { snapshot, projection: { composition }, controller: { signal }, files } = value;
    const selected = snapshot.compositions.find(entry => entry.id === composition)!;
    const items = new Map([
      ...flattenNlePictureTracks(selected.picture.tracks),
      ...(selected.picture.signals ?? []),
    ].flatMap(track => track.items.map(item => [item.id, { item, track }] as const)));
    const frames = [...new Set(selected.picture.transitions
      .filter(transition => {
        const out = items.get(transition.outgoing);
        const inc = items.get(transition.incoming);
        return out?.track.enabled === true && out.item.enabled
          && inc?.track.enabled === true && inc.item.enabled && transition.enabled !== false;
      })
      .map(transition =>
        Math.max(0, Math.floor(studioFramePosition(items.get(transition.incoming)!.item.start, value.rate)))))].sort((a, b) => a - b);
    const pending = prepareNleCompilation({
      host: this.host,
      document: this.documentPath,
      snapshot,
      composition,
      signal,
      fileReads: files,
      pictureOnly: true,
      includeWarnings: false,
      cache: this.#compilationCache,
      pictureDemand: { frameRate: value.rate, frames },
    }).catch(error => {
      if (value.compilation === pending) delete value.compilation;
      throw error;
    }).finally(() => this.#watchInputs(value));
    value.compilation = pending;
    return pending;
  }

  #window(value: ProgrammeEntry, frame: number, clientId?: string): PictureWindow {
    const composition = value.snapshot.compositions.find(c => c.id === value.projection.composition)!;
    const frameCount = exactTemporalFrameCount(nleCompositionDuration(value.snapshot, composition), value.rate);
    if (!Number.isSafeInteger(frame) || frame < 0) throw new Error("Invalid Programme frame demand.");
    const clampedFrame = Math.min(frame, Math.max(0, frameCount - 1));
    const size = programmePictureFrames(value.rate.numerator / value.rate.denominator);
    const start = Math.floor(clampedFrame / size) * size;
    const end = Math.min(frameCount, start + size);
    const key = clientId === undefined ? `${start}-${end}` : `${start}-${end}@${clientId}`;
    let window = value.windows.get(key);
    if (window === undefined) {
      window = {
        key,
        start,
        end,
        frameCount,
        ...(clientId === undefined ? {} : { clientId }),
        controller: new AbortController(),
        placementElements: new Map(),
      };
      value.windows.set(key, window);
    }
    // Retain the current, preceding, and prefetched windows within the bounded LRU.
    value.windows.delete(key);
    value.windows.set(key, window);
    while (value.windows.size > programmePictureWindowLimit) {
      const oldest = [...value.windows].find(([, candidate]) =>
        candidate !== window && candidate !== this.#latestServed?.window,
      )?.[0];
      if (oldest === undefined) break;
      const retired = value.windows.get(oldest)!;
      value.windows.delete(oldest);
      this.#trackRetiring(this.#closeWindow(retired));
    }
    return window;
  }

  async #closeWindow(window: PictureWindow): Promise<void> {
    if (this.#latestServed?.window === window) this.#latestServed = undefined;
    window.controller.abort();
    await Promise.allSettled([window.program, window.state]);
    this.#releaseOwnerResources(window);
  }

  #prepare(value: ProgrammeEntry, window: PictureWindow): Promise<PictureProgram> {
    return prepareWindowProgram({
      host: this.host,
      documentPath: this.documentPath,
      compilationCache: this.#compilationCache,
      observedTemporalDemand: this.#observedTemporalDemand,
      value,
      window,
      onComplete: () => this.#watchInputs(value),
    });
  }

  #state(value: ProgrammeEntry, window: PictureWindow): Promise<PictureProgramState> {
    if (window.state !== undefined) return window.state;
    const pending = this.#prepare(value, window).then(program => this.#materializer.materialize(program, resource => {
      value.controller.signal.throwIfAborted();
      return this.#leaseResource(window, resource);
    })).catch(error => {
      if (window.state === pending) delete window.state;
      throw error;
    });
    window.state = pending;
    return pending;
  }

  #resolveRenditions(value: ProgrammeEntry, program: PictureProgram, window: PictureWindow): Promise<ResolvedRenditions> {
    return resolveWindowRenditions({
      host: this.host,
      value,
      program,
      window,
      leaseResource: (w, resource) => this.#leaseResource(w, resource),
    });
  }

  #recordServed(programme: ProgrammeEntry, window: PictureWindow): void {
    const previous = this.#latestServed?.programme;
    this.#latestServed = { programme, window };
    if (previous !== undefined && previous !== programme && previous !== this.#current && previous !== this.#active) {
      this.#remember(previous);
    }
  }

  async prepareWindow(generation: string, frame: number, clientId?: string): Promise<void> {
    const value = this.#find(generation);
    await this.#state(value, this.#window(value, frame, clientId));
  }

  async transitionPictures(generation: string): Promise<NleStudioTransitionPictureRoom> {
    const value = this.#find(generation);
    const active = value.snapshot.compositions.find(entry => entry.id === value.projection.composition)!;
    const activePictureItems = new Set([
      ...flattenNlePictureTracks(active.picture.tracks),
      ...(active.picture.signals ?? []),
    ].flatMap(track => track.enabled ? track.items.filter(item => item.enabled).map(item => item.id) : []));
    if (!active.picture.transitions.some(t => activePictureItems.has(t.outgoing) && activePictureItems.has(t.incoming) && t.enabled !== false)) return {};
    const { transitionPictureRoom } = await this.#compile(value);
    value.controller.signal.throwIfAborted();
    const frame = (time: ExactTemporalValue) => studioFramePosition(time, value.rate);
    const projectEdge = ({ duration, roll }: NleTransitionPictureEdgeRoom): NleStudioTransitionPictureEdgeRoom => ({
      movingFrames: frame(duration),
      ...(roll === undefined ? {} : { roll: { minimumDeltaFrames: frame(roll.start), maximumDeltaFrames: frame(roll.end) } }),
    });
    return Object.fromEntries(Object.entries(transitionPictureRoom).map(([id, { incoming, outgoing }]) => [id, {
      ...(incoming === undefined ? {} : { incoming: projectEdge(incoming) }),
      ...(outgoing === undefined ? {} : { outgoing: projectEdge(outgoing) }),
    }]));
  }

  async state(generation: string, frame = 0, clientId?: string): Promise<NleStudioProgrammeStateResponse> {
    const value = this.#find(generation);
    const window = this.#window(value, frame, clientId);
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    const [state, renditions] = await Promise.all([this.#state(value, window), this.#resolveRenditions(value, program, window)]);
    value.controller.signal.throwIfAborted();
    this.#recordServed(value, window);
    return {
      generation,
      state,
      presentation: buildProgrammePresentation(value, program, window, value.tier, renditions, value.projection.draft !== undefined),
    };
  }

  async renditions(generation: string, key: string): Promise<ResolvedRenditions> {
    const value = this.#find(generation);
    const window = value.windows.get(key);
    if (window === undefined) throw new Error("Requested preview window is no longer available.");
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    return await this.#resolveRenditions(value, program, window);
  }

  /**
   * Stateless preview update: computes an incremental `PictureProgramUpdate` diff against the
   * client-supplied `(base, baseWindow)` when present in the bounded LRU, or falls back to a
   * self-contained `replacePictureProgramState` payload when the baseline was evicted.
   */
  async update(
    generation: string,
    base: string,
    revision: number,
    baseWindow: string,
    frame: number,
    clientId?: string,
  ) {
    const value = this.#find(generation);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid preview baseline revision.");
    const window = this.#window(value, frame, clientId);
    const previous = this.#findOptional(base);
    const beforeWindow = previous !== undefined && baseWindow.length > 0
      ? previous.windows.get(baseWindow)
      : undefined;

    const [after, program] = await Promise.all([this.#state(value, window), this.#prepare(value, window)]);
    value.controller.signal.throwIfAborted();
    const renditions = await this.#resolveRenditions(value, program, window);
    value.controller.signal.throwIfAborted();

    let updatePayload;
    if (previous !== undefined && beforeWindow !== undefined) {
      try {
        const before = await this.#state(previous, beforeWindow);
        updatePayload = diffPictureProgramState(before, after, revision, revision + 1);
      } catch {
        updatePayload = replacePictureProgramState(after, revision, revision + 1);
      }
    } else {
      updatePayload = replacePictureProgramState(after, revision, revision + 1);
    }

    this.#recordServed(value, window);
    return {
      generation,
      update: updatePayload,
      presentation: buildProgrammePresentation(value, program, window, value.tier, renditions, value.projection.draft !== undefined),
    };
  }

  /** Return the projection of the latest served compiled preview window for Tier 0 live overrides. */
  liveOverrideProjection(): NleStudioProgrammeProjection | undefined {
    return this.#latestServed?.programme.projection;
  }

  tryLiveOverrides(
    candidateProject: NleProject,
    compositionId: string,
    edits: readonly NleDraftEdit[],
  ): { readonly generation: string; readonly overrides: readonly PictureNodeOverride[] } | undefined {
    const served = this.#latestServed;
    if (served === undefined) return undefined;
    return evaluateLiveOverridesForWindow(served.programme, served.window, candidateProject, compositionId, edits);
  }

  resourceByKey(key: string): MediaResource {
    const entry = this.#resources.get(key);
    if (entry === undefined) throw new Error("Preview resource is no longer leased.");
    return entry.resource;
  }

  audioPlan(generation: string, requestSignal: AbortSignal): Promise<ProgrammeAudioPlan> {
    const value = this.#find(generation);
    return this.#audioPlanner.audioPlan(
      {
        snapshot: value.snapshot,
        composition: value.projection.composition,
        rate: value.rate,
        signal: value.controller.signal,
      },
      requestSignal,
    );
  }

  audioBuffer(
    generation: string,
    frame: number,
    requestSignal: AbortSignal,
    options?: { readonly prewarm?: boolean },
  ): Promise<ProgrammeAudioBufferResult> {
    const value = this.#find(generation);
    return this.#audioPlanner.audioBuffer(
      {
        snapshot: value.snapshot,
        composition: value.projection.composition,
        rate: value.rate,
        signal: value.controller.signal,
      },
      frame,
      requestSignal,
      options,
    );
  }
}
