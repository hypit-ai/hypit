import { statSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import type { AudioAutomationTrack, AudioProgram } from "@hypit/picture-program/audio";
import { DEFAULT_PICTURE_OUTPUT_BACKGROUND, HtmlProgramMaterializer, htmlPictureElementId, htmlProgramDocument, diffHtmlProgramState, type HtmlProgramState, type HtmlProgram } from "@hypit/picture-program";
import type { HtmlFrameExecutor, HtmlRenderSegmentStore, HtmlSourceFrames, HtmlPictureMeasurements } from "@hypit/picture-program/video";
import { classifyVideoContainerTransport, type MediaProxyProfile, type MediaResource } from "@hypit/media";
import { assertLocalAudioProgramExecutable, openLocalAudioProgramBuffer, type LocalAudioProgramBuffer,
  type LocalMediaToolchainOptions } from "@hypit/render-local/media";
import { indexNleProject, nleCompositionDuration, type NleProject } from "../index.js";
import {
  NleCompilationCache,
  prepareNleCompilation,
  prepareNleCompositionAudio,
  type NlePicturePlacementPart,
  type NleTransitionPictureEdgeRoom,
  type PreparedNleCompilation,
} from "../delivery/index.js";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import { compareExactTemporalValues, exactTemporalFrameCount, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import { nleStudioPreviewTierScale, programmeAudioFrames, programmeAudioSampleRate, programmePictureFrames, programmePictureWindowLimit, type NleStudioPreviewTier, type ProgrammePictureSample } from "./programme-transport.js";
import { sharedProjectSegmentCoordinator, type ProjectSegmentCoordinator } from "./segment-coordinator.js";
import { renderProgrammeDriverScript } from "./programme-driver.js";
import type {
  NleStudioProgrammeProjection,
  NleStudioProgrammeSourceRendition,
  NleStudioTransitionPictureEdgeRoom,
  NleStudioTransitionPictureRoom,
} from "./protocol.js";
import { studioFramePosition, studioFrameTime } from "./timeline-time.js";

const compilationCachesByProject = new WeakMap<ProjectHost, NleCompilationCache>();

function sharedCompilationCache(host: ProjectHost): NleCompilationCache {
  let cache = compilationCachesByProject.get(host);
  if (cache === undefined) {
    cache = new NleCompilationCache();
    compilationCachesByProject.set(host, cache);
  }
  return cache;
}

export type NleStudioProgrammeSegmentOptions = {
  readonly store?: HtmlRenderSegmentStore;
  readonly scope?: string;
};

export type ProgrammeWebAudioCue = {
  readonly url: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly sourceOffsetSec: number;
  readonly playbackRate: number;
  readonly gain: number;
  readonly gainTracks?: readonly AudioAutomationTrack[];
  readonly pan?: number;
  readonly panTrack?: AudioAutomationTrack;
};

export type ProgrammeAudioPlan =
  | { readonly kind: "silent" }
  | { readonly kind: "webaudio"; readonly durationSec: number; readonly cues: readonly ProgrammeWebAudioCue[] }
  | { readonly kind: "server-wav" };

const SIMPLE_VOLUME_FILTER = /^\{\{input:signal\}\}volume=([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\{\{output\}\}$/u;

function exactSeconds(value: ExactTemporalValue): number {
  return Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;
}

function buildWebAudioPlan(
  program: AudioProgram,
  leaseResource: (resource: MediaResource) => string,
): ProgrammeAudioPlan {
  const durationSec = exactSeconds(program.domain.duration);
  if (!(durationSec > 0)) return { kind: "silent" };
  const cues: ProgrammeWebAudioCue[] = [];

  const visit = (
    nodeId: string,
    clipStart: number,
    clipEnd: number,
    gain: number,
    gainTracks: readonly AudioAutomationTrack[],
    pan: number | undefined,
    panTrack: AudioAutomationTrack | undefined,
  ): boolean => {
    if (clipEnd <= clipStart) return true;
    const node = program.nodes[nodeId];
    if (node === undefined) return false;
    switch (node.kind) {
      case "silence":
        return true;
      case "mix":
        for (const input of node.inputs) {
          if (!visit(input, clipStart, clipEnd, gain, gainTracks, pan, panTrack)) return false;
        }
        return true;
      case "restrict": {
        const rStart = Math.max(clipStart, exactSeconds(node.range.start));
        const rEnd = Math.min(clipEnd, exactSeconds(node.range.end));
        return visit(node.input, rStart, rEnd, gain, gainTracks, pan, panTrack);
      }
      case "automation": {
        let nextGain = gain;
        let nextGainTracks = gainTracks;
        if (typeof node.gain === "number") {
          nextGain *= node.gain;
        } else if (node.gain !== undefined) {
          nextGainTracks = [...gainTracks, node.gain];
        }
        let nextPan = pan;
        let nextPanTrack = panTrack;
        if (node.pan !== undefined) {
          const isStaticCenter = typeof node.pan === "number" && node.pan === 0;
          if (!isStaticCenter) {
            // Multiple stacked panners compose non-linearly in equal-power stereo matrix -> render exact server WAV.
            if (nextPan !== undefined || nextPanTrack !== undefined) return false;
            if (typeof node.pan === "number") nextPan = node.pan;
            else nextPanTrack = node.pan;
          }
        }
        return visit(node.input, clipStart, clipEnd, nextGain, nextGainTracks, nextPan, nextPanTrack);
      }
      case "process": {
        if (Object.keys(node.program.controls).length > 0) return false;
        const inputKeys = Object.keys(node.inputs);
        if (inputKeys.length !== 1 || inputKeys[0] !== "signal") return false;
        const match = SIMPLE_VOLUME_FILTER.exec(node.program.filter.trim());
        if (match === null) return false;
        const factor = Number(match[1]);
        if (!Number.isFinite(factor) || factor < 0) return false;
        return visit(node.inputs.signal!, clipStart, clipEnd, gain * factor, gainTracks, pan, panTrack);
      }
      case "media": {
        if (node.mapping.stages.length !== 1) return false;
        const stage = node.mapping.stages[0]!;
        if (stage.pieces.length !== 1) return false;
        const piece = stage.pieces[0]!;
        if (!("rate" in piece) || piece.wrap !== undefined) return false;
        const rate = piece.rate.numerator / piece.rate.denominator;
        if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) return false;
        const baseStart = exactSeconds(node.targetStart);
        const pieceStart = baseStart + exactSeconds(piece.target.start);
        const pieceEnd = baseStart + exactSeconds(piece.target.end);
        const rangeStart = Math.max(clipStart, exactSeconds(node.targetRange.start), pieceStart);
        const rangeEnd = Math.min(clipEnd, exactSeconds(node.targetRange.end), pieceEnd);
        if (rangeEnd <= rangeStart) return true;
        const sourceOffsetSec = exactSeconds(piece.sourceAtStart) + (rangeStart - pieceStart) * rate;
        if (sourceOffsetSec < -1e-4) return false;
        if (gain > 1e-6) {
          cues.push({
            url: leaseResource(node.media.resource),
            startSec: rangeStart,
            endSec: rangeEnd,
            sourceOffsetSec: Math.max(0, sourceOffsetSec),
            playbackRate: rate,
            gain,
            ...(gainTracks.length === 0 ? {} : { gainTracks }),
            ...(pan === undefined ? {} : { pan }),
            ...(panTrack === undefined ? {} : { panTrack }),
          });
        }
        return true;
      }
      case "composition":
        return false;
    }
  };

  if (!visit(program.root, 0, durationSec, 1, [], undefined, undefined)) return { kind: "server-wav" };
  if (cues.length === 0) return { kind: "silent" };
  cues.sort((a, b) => a.startSec - b.startSec);
  return { kind: "webaudio", durationSec, cues };
}

type PictureWindow = {
  readonly key: string;
  readonly start: number;
  readonly end: number;
  readonly frameCount: number;
  readonly controller: AbortController;
  readonly placementElements: Map<string, (NlePicturePlacementPart & { readonly element: string })[]>;
  program?: Promise<HtmlProgram>;
  state?: Promise<HtmlProgramState>;
  sources?: Promise<HtmlSourceFrames>;
};

type Programme = {
  readonly key: string;
  revision: number;
  projection: NleStudioProgrammeProjection;
  readonly controller: AbortController;
  readonly snapshot: NleProject;
  readonly rate: TemporalRate;
  tier: NleStudioPreviewTier;
  readonly files: ProjectFileReads;
  readonly windows: Map<string, PictureWindow>;
  readonly usedMedia: Set<string>;
  readonly resolvedMedia: Map<string, string>;
  compilation?: Promise<PreparedNleCompilation>;
  inputsChanged?: boolean;
};

type SharedAudio = {
  readonly signature: string;
  readonly files: ProjectFileReads;
  readonly controller: AbortController;
  readonly audio: ReturnType<typeof prepareNleCompositionAudio>;
  buffer?: LocalAudioProgramBuffer;
};

const programmeRecentLimit = 8;
const programmeAudioCacheLimit = 4;

function audioSignature(project: NleProject, compositionId: string, rate: TemporalRate): string {
  const seen = new Set<string>();
  const visit = (id: string): unknown => {
    if (seen.has(id)) return id;
    seen.add(id);
    const composition = project.compositions.find(entry => entry.id === id);
    if (composition === undefined) return null;
    const tracks = composition.audio.tracks.flatMap(track => {
      if (!track.enabled) return [];
      const items = track.items.flatMap<unknown>(item => {
        if (!item.enabled) return [];
        const processes = (item.processes ?? []).filter(p => p.enabled).map(p => ({
          id: p.id, operator: p.operator, parameters: p.parameters, parameterRefs: p.parameterRefs,
          assets: p.assets, activeRange: p.activeRange, controlTime: p.controlTime, animations: p.animations,
        }));
        return [{
          kind: "present", id: item.id, source: item.source, start: item.start, duration: item.duration,
          sourceTime: item.sourceTime,
          gain: item.gain, pan: item.pan, animations: item.animations,
          ...(item.source === "media" ? { asset: item.asset } : {}),
          ...(item.source === "composition" ? { sourceWindow: item.sourceWindow, child: visit(item.composition) } : {}),
          processes,
        }];
      });
      if (items.length === 0) return [];
      const trackProcesses = (track.processes ?? []).filter(p => p.enabled).map(p => ({
        id: p.id, operator: p.operator, parameters: p.parameters, parameterRefs: p.parameterRefs,
        assets: p.assets, activeRange: p.activeRange, controlTime: p.controlTime, animations: p.animations,
      }));
      return [{
        id: track.id, audioBus: track.audioBus, gain: track.gain, pan: track.pan,
        animations: track.animations, sends: track.sends, processes: trackProcesses, items,
      }];
    });
    const activeAudioItems = new Set(composition.audio.tracks.flatMap(track =>
      track.enabled ? track.items.filter(item => item.enabled).map(item => item.id) : []));
    const audioCrossfades = composition.audio.crossfades.filter(c =>
      activeAudioItems.has(c.outgoing) && activeAudioItems.has(c.incoming) && c.enabled !== false);
    return { id, duration: nleCompositionDuration(project, composition), tracks, audioBuses: composition.audio.buses, audioCrossfades };
  };
  const operatorRecords = (project.parameterRecords ?? []).filter(r => r.target === "operator");
  return JSON.stringify([rate, operatorRecords, visit(compositionId)]);
}

/**
 * Scale a Composition canvas by a fixed monitor output tier: full is the Composition
 * canvas, half and quarter are exact fractions of it. Display scaling is the monitor's
 * job, so the tier never depends on how large the monitor happens to be. Delivery never
 * uses this.
 */
export function previewCanvas(source: { readonly width: number; readonly height: number },
  tier: NleStudioPreviewTier = "full") {
  return previewCanvasAtScale(source, nleStudioPreviewTierScale[tier]);
}

/** Scale a Composition canvas so its longest edge does not exceed the given extent. */
export function previewCanvasExtent(source: { readonly width: number; readonly height: number }, maximumEdge: number) {
  return previewCanvasAtScale(source, Math.min(1, maximumEdge / Math.max(source.width, source.height)));
}

function previewCanvasAtScale(source: { readonly width: number; readonly height: number }, scale: number) {
  const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2);
  const maxWidth = even(source.width);
  const maxHeight = even(source.height);
  const boundedScale = Math.min(1, Math.max(0, scale));
  return {
    width: Math.min(maxWidth, even(source.width * boundedScale)),
    height: Math.min(maxHeight, even(source.height * boundedScale)),
    background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  };
}

/** Preview Media never displays larger than the Composition canvas, so the canvas is the proxy profile. */
function previewMediaProfile(canvas: { readonly width: number; readonly height: number }): MediaProxyProfile {
  return { id: `preview-${canvas.width}x${canvas.height}`, maxWidth: canvas.width, maxHeight: canvas.height };
}

type ResolvedRenditions = {
  readonly sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
};

function resolveCompositorNode(program: HtmlProgram, elementId: string): string | undefined {
  const compNodes = program.document.compositor.nodes;
  const htmlNodes = program.document.nodes;
  let cur: string | undefined = htmlPictureElementId(elementId);
  const seen = new Set<string>();
  while (cur !== undefined && !seen.has(cur)) {
    if (Object.hasOwn(compNodes, cur)) return cur;
    seen.add(cur);
    const htmlNode: { readonly children: readonly string[] } | undefined = htmlNodes[cur];
    cur = htmlNode !== undefined && htmlNode.children.length === 1 ? htmlNode.children[0] : undefined;
  }
  return undefined;
}

function programmePresentation(
  program: HtmlProgram,
  window: PictureWindow,
  tier: NleStudioPreviewTier,
  renditions: ResolvedRenditions,
  draft: boolean,
) {
  const placements = window.placementElements;
  const { width, height } = program.canvas;
  const lookAhead = Math.max(1, Math.ceil(2 * program.frameRate.numerator / program.frameRate.denominator));
  const samples: ProgrammePictureSample[] = [];
  const itemNodes: Record<string, string> = {};
  for (const [item, parts] of placements) {
    const fit = parts.find(part => part.kind === "fit");
    if (fit?.kind === "fit") samples.push([item, { width: fit.sample.width, height: fit.sample.height }]);
    const root = parts.find(part => part.kind === "root");
    if (root !== undefined) {
      const nodeId = resolveCompositorNode(program, root.element);
      if (nodeId !== undefined) itemNodes[item] = nodeId;
    }
  }
  return {
    width, height,
    background: program.canvas.background,
    fps: program.frameRate.numerator / program.frameRate.denominator,
    density: nleStudioPreviewTierScale[tier],
    draft,
    sourceRenditions: renditions.sourceRenditions,
    lookAhead, samples, itemNodes, window: window.key, start: window.start, end: window.end, frameCount: window.frameCount,
  };
}

function programmeDriver(
  generation: string,
  program: HtmlProgram,
  window: PictureWindow,
  tier: NleStudioPreviewTier,
  renditions: ResolvedRenditions,
  draft: boolean,
) {
  return renderProgrammeDriverScript({
    generation,
    background: program.canvas.background,
    presentation: programmePresentation(program, window, tier, renditions, draft),
  });
}

/** One Studio session's Picture documents and their handoff to the browser. */
export class NleStudioProgramme {
  #current: Programme | undefined;
  readonly #recent = new Map<string, Programme>();
  #active: Programme | undefined;
  #installed: Programme | undefined;
  #installing: Programme | undefined;
  #installedWindow: PictureWindow | undefined;
  #installingWindow: PictureWindow | undefined;
  readonly #pendingInstallations = new Map<PictureWindow, Programme>();
  readonly #sharedAudios = new Map<string, SharedAudio>();
  readonly #resources = new Map<string, { resource: MediaResource; owners: Set<PictureWindow> }>();
  #revision = 0;
  readonly #compilationCache: NleCompilationCache;
  readonly segments: ProjectSegmentCoordinator;
  #materializer = new HtmlProgramMaterializer();
  #measurements: Promise<HtmlPictureMeasurements> | undefined;
  #fileCheck: ReturnType<typeof setTimeout> | undefined;
  readonly #retiring = new Set<Promise<unknown>>();

  constructor(readonly host: ProjectHost, readonly documentPath: string, readonly executor: HtmlFrameExecutor,
    readonly mediaTools?: LocalMediaToolchainOptions, readonly onInputsChanged?: () => void,
    readonly onProxyReady?: () => void, segmentOptions?: NleStudioProgrammeSegmentOptions) {
    this.#compilationCache = sharedCompilationCache(host);
    this.segments = sharedProjectSegmentCoordinator(
      host,
      this.#compilationCache,
      segmentOptions?.store,
      segmentOptions?.scope,
    );
    this.#unsubscribeProxies = host.assets.proxies?.subscribe(change => {
      this.#scheduleProxyRefresh(change.reference, change.profile);
    });
  }

  get compilationCache(): NleCompilationCache {
    return this.#compilationCache;
  }

  get measurePictures(): NonNullable<HtmlFrameExecutor["measurePictures"]> {
    return this.#measurePictures;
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
        || change.profile.maxHeight !== expectedProfile.maxHeight) continue;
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

  #leaseResource(window: PictureWindow, resource: MediaResource): string {
    const info = statSync(resource.address);
    const key = createHash("sha256").update(JSON.stringify([resource, info.dev, info.ino, info.mtimeMs, info.ctimeMs])).digest("hex");
    const entry = this.#resources.get(key) ?? { resource, owners: new Set<PictureWindow>() };
    entry.owners.add(window);
    this.#resources.set(key, entry);
    return `../../programme-assets/${key}`;
  }

  async #resolveRenditions(value: Programme, program: HtmlProgram, window: PictureWindow): Promise<ResolvedRenditions> {
    const renditions = this.host.assets.renditions;
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition);
    const profile = composition === undefined ? undefined : previewMediaProfile(composition.picture.canvas);
    const sourceRenditions: Record<string, NleStudioProgrammeSourceRendition> = {};
    const signal = AbortSignal.any([value.controller.signal, window.controller.signal]);
    for (const source of program.videoSources) {
      if (source.assetPath !== undefined) value.usedMedia.add(source.assetPath);
      if (renditions !== undefined) {
        const resolved = source.assetPath !== undefined
          ? await renditions.resolveVideo({
              reference: { path: source.assetPath },
              intent: "interactive",
              ...(profile === undefined ? {} : { profile }),
              signal,
            })
          : await renditions.resolveVideoResource({
              resource: source.resource,
              streamIndex: source.streamIndex,
              presentationStart: source.presentationStart,
              interpretation: source.interpretation,
              signal,
            });
        if (source.assetPath !== undefined) {
          value.resolvedMedia.set(source.assetPath, resolved.resource.address);
        }
        sourceRenditions[source.id] = {
          url: this.#leaseResource(window, resolved.resource),
          transport: resolved.transport,
          interpretation: resolved.interpretation,
        };
      } else {
        sourceRenditions[source.id] = {
          url: this.#leaseResource(window, source.resource),
          transport: classifyVideoContainerTransport({
            mediaType: source.resource.mediaType,
            address: source.resource.address,
            alphaMode: source.interpretation.picture.alphaMode,
          }),
          interpretation: source.interpretation,
        };
      }
    }
    return { sourceRenditions };
  }

  #remember(value: Programme | undefined): void {
    if (value === undefined) return;
    const id = value.projection.generation;
    this.#recent.delete(id);
    this.#recent.set(id, value);
    while (this.#recent.size > programmeRecentLimit) {
      const oldest = [...this.#recent.values()].find(candidate => candidate !== this.#current
        && candidate !== this.#active && candidate !== this.#installed && candidate !== this.#installing
        && !this.#isPendingInstallation(candidate));
      if (oldest === undefined) break;
      this.#recent.delete(oldest.projection.generation);
      this.#retire(oldest);
    }
  }

  #isPendingInstallation(value: Programme): boolean {
    for (const candidate of this.#pendingInstallations.values()) {
      if (candidate === value) return true;
    }
    return false;
  }

  #trackPendingInstallation(value: Programme, window: PictureWindow): void {
    this.#pendingInstallations.delete(window);
    this.#pendingInstallations.set(window, value);
    while (this.#pendingInstallations.size > 8) {
      const oldestWindow = this.#pendingInstallations.keys().next().value!;
      this.#pendingInstallations.delete(oldestWindow);
    }
  }

  invalidateAudio(): void {
    for (const shared of this.#sharedAudios.values()) this.#retireAudio(shared);
    this.#sharedAudios.clear();
  }

  #retireAudio(value: SharedAudio | undefined): void {
    if (value === undefined) return;
    value.controller.abort();
    const closed = (async () => {
      await Promise.allSettled([value.audio]);
      await value.buffer?.close();
    })();
    this.#retiring.add(closed);
    void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
  }

  select(key: string, composition: string, snapshot: NleProject, rate: TemporalRate, projectRevision: number,
    draft?: import("@hypit/nle/surface").NleDraftProjection, tier: NleStudioPreviewTier = "full"): NleStudioProgrammeProjection {
    const syncSegments = () => {
      if (draft !== undefined) return;
      const comp = snapshot.compositions.find(entry => entry.id === composition);
      const canvas = comp === undefined ? { width: 1920, height: 1080 } : previewCanvas(comp.picture.canvas, "full");
      this.segments.syncComposition({
        documentPath: this.documentPath,
        composition,
        snapshot,
        rate,
        canvas: { width: canvas.width, height: canvas.height },
        measurePictures: this.#measurePictures,
      });
    };
    const refreshMetadata = (entry: Programme, bumpRevision: boolean): NleStudioProgrammeProjection => {
      if (bumpRevision) entry.revision = ++this.#revision;
      if (bumpRevision || entry.tier !== tier || entry.projection.proxyGeneration !== this.#proxyGeneration) {
        entry.tier = tier;
        entry.projection = {
          ...entry.projection,
          tier,
          proxyGeneration: this.#proxyGeneration,
          contentRevision: bumpRevision ? entry.revision : ++this.#revision,
        };
      }
      return entry.projection;
    };
    if (this.#current?.key === key && !this.#current.inputsChanged) {
      if (this.#current.files.isCurrent()) {
        return refreshMetadata(this.#current, false);
      }
      this.#current.inputsChanged = true;
      this.onInputsChanged?.();
    }
    this.#stopFileCheck();
    const cached = [...this.#recent.values()].find(candidate =>
      candidate.key === key
      && !candidate.inputsChanged
      && !candidate.controller.signal.aborted
      && candidate.files.isCurrent());
    if (cached !== undefined) {
      const previous = this.#current;
      this.#recent.delete(cached.projection.generation);
      if (previous !== undefined && previous !== cached) this.#remember(previous);
      this.#current = cached;
      const projection = refreshMetadata(cached, true);
      syncSegments();
      this.#watchInputs(cached);
      return projection;
    }
    const previous = this.#current;
    if (previous !== undefined) this.#remember(previous);
    const generation = randomUUID();
    const projection: NleStudioProgrammeProjection = {
      generation, composition, projectRevision, contentRevision: ++this.#revision, tier,
      proxyGeneration: this.#proxyGeneration,
      ...(draft === undefined ? {} : { draft }), document: `api/programme/${generation}/index.html`,
    };
    const nextProgramme: Programme = {
      key, revision: this.#revision, projection, snapshot, rate, tier,
      controller: new AbortController(), files: new ProjectFileReads(this.host.files), windows: new Map(),
      usedMedia: new Set(indexNleProject(snapshot).assetPaths()), resolvedMedia: new Map(),
    };
    this.#current = nextProgramme;
    syncSegments();
    return projection;
  }

  clear(): void {
    this.#stopFileCheck();
    this.#materializer = new HtmlProgramMaterializer();
    this.invalidateAudio();
    const measurements = this.#measurements; this.#measurements = undefined;
    if (measurements !== undefined) {
      const closed = measurements.then(session => session.close());
      this.#retiring.add(closed);
      void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
    }
    const retiring = new Set([this.#current, ...this.#recent.values(), this.#active, this.#installed, this.#installing,
      ...this.#pendingInstallations.values()]);
    this.#installed = undefined; this.#installing = undefined;
    this.#installedWindow = undefined; this.#installingWindow = undefined;
    this.#pendingInstallations.clear();
    this.#recent.clear();
    for (const value of retiring) this.#retire(value);
    this.#resources.clear();
    this.#current = undefined;
    this.#active = undefined;
  }

  async close(): Promise<void> {
    this.#unsubscribeProxies?.();
    if (this.#proxyRefresh !== undefined) {
      clearTimeout(this.#proxyRefresh);
      this.#proxyRefresh = undefined;
    }
    this.#proxyChanges.clear();
    this.clear();
    await Promise.allSettled(this.#retiring);
  }

  #retire(value: Programme | undefined): void {
    if (value === undefined || value === this.#installed || value === this.#installing
      || value === this.#current || value === this.#active || this.#isPendingInstallation(value)) return;
    this.#recent.delete(value.projection.generation);
    value.controller.abort();
    const closed = (async () => {
      await Promise.allSettled([value.compilation]);
      await Promise.all([...value.windows.values()].map(window => this.#closeWindow(window)));
    })();
    this.#retiring.add(closed);
    void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
  }

  activate(generation: string): void {
    const next = this.#findOptional(generation);
    if (next === undefined || next.revision <= (this.#active?.revision ?? 0)) return;
    const previousActive = this.#active;
    this.#active = next;
    if (previousActive !== undefined && previousActive !== next) {
      if (previousActive.projection.composition === next.projection.composition) {
        this.#retire(previousActive);
      } else {
        this.#remember(previousActive);
      }
    }
    for (const candidate of [...this.#recent.values()]) {
      if (candidate.projection.composition === next.projection.composition && candidate.revision < next.revision) {
        this.#retire(candidate);
      }
    }
  }

  #findOptional(generation: string): Programme | undefined {
    return [this.#current, this.#active, this.#installed, this.#installing].find(entry => entry?.projection.generation === generation)
      ?? this.#recent.get(generation);
  }

  #find(generation: string): Programme {
    const value = this.#findOptional(generation);
    if (value === undefined) throw new Error("Studio Programme preview is no longer available.");
    return value;
  }

  #stopFileCheck(): void {
    if (this.#fileCheck !== undefined) clearTimeout(this.#fileCheck);
    this.#fileCheck = undefined;
  }

  #watchInputs(value: Programme): void {
    if (this.#current !== value || value.controller.signal.aborted || this.onInputsChanged === undefined || this.#fileCheck !== undefined) return;
    this.#fileCheck = setTimeout(() => {
      this.#fileCheck = undefined;
      if (this.#current !== value) return;
      if (value.files.isCurrent()) this.#watchInputs(value);
      else {
        value.inputsChanged = true;
        this.onInputsChanged?.();
      }
    }, 1000);
    this.#fileCheck.unref();
  }

  readonly #measurePictures: NonNullable<HtmlFrameExecutor["measurePictures"]> = async (pictures, signal) => {
    signal?.throwIfAborted();
    if (this.executor.openMeasurements === undefined) {
      if (this.executor.measurePictures === undefined) throw new Error("Studio Picture measurement is unavailable.");
      return this.executor.measurePictures(pictures, signal);
    }
    const opening = this.#measurements ??= this.executor.openMeasurements();
    const session = await opening.catch(error => {
      if (this.#measurements === opening) this.#measurements = undefined;
      throw error;
    });
    return session.measure(pictures, signal);
  };

  #compile(value: Programme): Promise<PreparedNleCompilation> {
    if (value.compilation !== undefined) return value.compilation;
    const { snapshot, projection: { composition }, controller: { signal }, files } = value;
    const selected = snapshot.compositions.find(entry => entry.id === composition)!;
    const items = new Map(selected.picture.tracks.flatMap(track => track.items.map(item => [item.id, { item, track }] as const)));
    const frames = [...new Set(selected.picture.transitions
      .filter(transition => {
        const out = items.get(transition.outgoing);
        const inc = items.get(transition.incoming);
        return out?.track.enabled === true && out.item.enabled
          && inc?.track.enabled === true && inc.item.enabled && transition.enabled !== false;
      })
      .map(transition =>
        Math.max(0, Math.floor(studioFramePosition(items.get(transition.incoming)!.item.start, value.rate)))))].sort((a,b) => a-b);
    const pending = prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: files, pictureOnly: true, cache: this.#compilationCache,
      pictureDemand: { frameRate: value.rate, frames },
      measurePictures: this.#measurePictures,
    }).catch(error => {
      if (value.compilation === pending) delete value.compilation;
      throw error;
    }).finally(() => this.#watchInputs(value));
    value.compilation = pending;
    return pending;
  }

  #window(value: Programme, frame: number): PictureWindow {
    const composition = value.snapshot.compositions.find(c => c.id === value.projection.composition)!;
    const frameCount = exactTemporalFrameCount(nleCompositionDuration(value.snapshot, composition), value.rate);
    if (!Number.isSafeInteger(frame) || frame < 0 || frame > frameCount) throw new Error("Invalid Programme frame demand.");
    const size = programmePictureFrames(value.rate.numerator / value.rate.denominator);
    const start = Math.floor(Math.min(frame, frameCount - 1) / size) * size;
    const end = Math.min(frameCount, start + size), key = `${start}-${end}`;
    let window = value.windows.get(key);
    if (window === undefined) {
      window = { key, start, end, frameCount, controller: new AbortController(), placementElements: new Map() };
      value.windows.set(key, window);
    }
    // Retain the current, preceding and prefetched windows, with one slot for an in-flight handoff.
    value.windows.delete(key); value.windows.set(key, window);
    while (value.windows.size > programmePictureWindowLimit) {
      const oldest = [...value.windows].find(([, candidate]) => candidate !== this.#installedWindow
        && candidate !== this.#installingWindow && candidate !== window
        && !this.#pendingInstallations.has(candidate))?.[0];
      if (oldest === undefined) break;
      const retired = value.windows.get(oldest)!; value.windows.delete(oldest);
      const closing = this.#closeWindow(retired); this.#retiring.add(closing);
      void closing.finally(() => this.#retiring.delete(closing)).catch(() => undefined);
    }
    return window;
  }

  async #closeWindow(window: PictureWindow): Promise<void> {
    this.#pendingInstallations.delete(window);
    window.controller.abort();
    await Promise.allSettled([window.program, window.state]);
    await (await window.sources?.catch(() => undefined))?.close();
    for (const [key, entry] of this.#resources) {
      entry.owners.delete(window); if (entry.owners.size === 0) this.#resources.delete(key);
    }
  }

  #prepare(value: Programme, window: PictureWindow): Promise<HtmlProgram> {
    if (window.program !== undefined) return window.program;
    const { snapshot, rate, projection: { composition } } = value;
    const signal = AbortSignal.any([value.controller.signal, window.controller.signal]);
    // The endpoint sample closes playback velocity at the last presented frame. It is
    // preparation lookahead, not an additional frame in the window's visible coverage.
    const sampleEnd = Math.min(window.frameCount, window.end + 1);
    const frames = Array.from({ length: sampleEnd - window.start }, (_, index) => window.start + index);
    // Always compile against full Composition logical extent; preview tier scales sampling density at runtime.
    const canvas = previewCanvas(snapshot.compositions.find(entry => entry.id === composition)!.picture.canvas, "full");
    const pending = prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: value.files,
      pictureOnly: true, pictureDemand: { frameRate: rate, frames }, cache: this.#compilationCache,
      measurePictures: this.#measurePictures,
    }).then(compilation => {
      signal.throwIfAborted();
      const compiled = compilation.compilePicture({ frameRate: rate, frames, canvas, onItemPlacement(part, element) {
        const elements = window.placementElements.get(part.item) ?? [];
        elements.push({ ...part, element }); window.placementElements.set(part.item, elements);
      } });
      return compiled;
    }).catch(error => {
      if (window.program === pending) delete window.program;
      throw error;
    }).finally(() => this.#watchInputs(value));
    window.program = pending;
    return pending;
  }

  async prepareWindow(generation: string, frame: number): Promise<void> {
    const value = this.#find(generation);
    await this.#state(value, this.#window(value, frame));
  }

  async transitionPictures(generation: string): Promise<NleStudioTransitionPictureRoom> {
    const value = this.#find(generation);
    const active = value.snapshot.compositions.find(entry => entry.id === value.projection.composition)!;
    const activePictureItems = new Set(active.picture.tracks.flatMap(track =>
      track.enabled ? track.items.filter(item => item.enabled).map(item => item.id) : []));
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

  async document(generation: string, frame = 0): Promise<string> {
    const value = this.#find(generation), window = this.#window(value, frame);
    this.#installing = value; this.#installingWindow = window;
    this.#trackPendingInstallation(value, window);
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    const [state, renditions] = await Promise.all([this.#state(value, window), this.#resolveRenditions(value, program, window)]);
    value.controller.signal.throwIfAborted();
    const html = htmlProgramDocument(state);
    const bodyEnd = html.lastIndexOf("</body>");
    return html.slice(0, bodyEnd) + programmeDriver(generation, program, window, value.tier, renditions, value.projection.draft !== undefined) + html.slice(bodyEnd);
  }

  async renditions(generation: string, key: string): Promise<ResolvedRenditions> {
    const value = this.#find(generation);
    const window = value.windows.get(key);
    if (window === undefined) throw new Error("Requested preview window is no longer available.");
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    return await this.#resolveRenditions(value, program, window);
  }

  #state(value: Programme, window: PictureWindow): Promise<HtmlProgramState> {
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

  async update(generation: string, base: string, revision: number, baseWindow: string, frame: number) {
    const value = this.#find(generation), previous = this.#find(base);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid installed preview revision.");
    const abandoned = this.#installing;
    this.#installing = value;
    if (abandoned !== value && abandoned !== this.#active && abandoned !== this.#current) this.#retire(abandoned);
    const beforeWindow = previous.windows.get(baseWindow);
    if (beforeWindow === undefined) throw new Error("Installed preview window is no longer available.");
    this.#installedWindow = beforeWindow;
    const window = this.#window(value, frame);
    this.#installingWindow = window;
    this.#trackPendingInstallation(value, window);
    const [before, after, program] = await Promise.all([this.#state(previous, beforeWindow), this.#state(value, window), this.#prepare(value, window)]);
    const renditions = await this.#resolveRenditions(value, program, window);
    return { generation, update: diffHtmlProgramState(before, after, revision, revision + 1),
      presentation: programmePresentation(program, window, value.tier, renditions, value.projection.draft !== undefined) };
  }

  installed(generation: string, key: string): void {
    const next = this.#find(generation), previous = this.#installed;
    const window = next.windows.get(key);
    if (window !== undefined && this.#installed === next && this.#installedWindow === window) return;
    const matchesPending = window !== undefined && this.#pendingInstallations.get(window) === next;
    const matchesInstalling = window !== undefined && this.#installing === next && this.#installingWindow === window;
    if (!matchesPending && !matchesInstalling) {
      throw new Error("Preview installation acknowledgement does not match the pending window.");
    }
    this.#pendingInstallations.delete(window);
    this.#installed = next; this.#installedWindow = window;
    if (matchesInstalling) {
      this.#installing = undefined; this.#installingWindow = undefined;
    }
    if (previous !== undefined && previous !== next && previous !== this.#active && previous !== this.#current) {
      if (previous.projection.composition === next.projection.composition) {
        this.#retire(previous);
      } else {
        this.#remember(previous);
      }
    }
  }

  resourceByKey(key: string): MediaResource {
    const entry = this.#resources.get(key);
    if (entry === undefined) throw new Error("Preview resource is no longer leased.");
    return entry.resource;
  }

  #leaseAudioResource(resource: MediaResource): string {
    const info = statSync(resource.address);
    const key = createHash("sha256").update(JSON.stringify([resource, info.dev, info.ino, info.mtimeMs, info.ctimeMs])).digest("hex");
    if (!this.#resources.has(key)) {
      this.#resources.set(key, { resource, owners: new Set<PictureWindow>() });
    }
    return `../../programme-assets/${key}`;
  }

  #ensureSharedAudio(value: Programme): SharedAudio {
    const signature = audioSignature(value.snapshot, value.projection.composition, value.rate);
    const existing = this.#sharedAudios.get(signature);
    if (existing !== undefined && existing.files.isCurrent() && !existing.controller.signal.aborted) {
      this.#sharedAudios.delete(signature);
      this.#sharedAudios.set(signature, existing);
      return existing;
    }
    if (existing !== undefined) {
      this.#sharedAudios.delete(signature);
      this.#retireAudio(existing);
    }
    const files = new ProjectFileReads(this.host.files);
    const controller = new AbortController();
    const nextShared: SharedAudio = {
      signature,
      files,
      controller,
      audio: prepareNleCompositionAudio({
        host: this.host, document: this.documentPath, snapshot: value.snapshot, composition: value.projection.composition,
        fileReads: files, signal: controller.signal, profile: { sampleRate: programmeAudioSampleRate, channels: 2 },
      }).then(program => {
        if (program !== undefined && this.mediaTools !== undefined) assertLocalAudioProgramExecutable(program);
        return program;
      }).catch(error => {
        if (this.#sharedAudios.get(signature) === nextShared) this.#sharedAudios.delete(signature);
        throw error;
      }),
    };
    this.#sharedAudios.set(signature, nextShared);
    while (this.#sharedAudios.size > programmeAudioCacheLimit) {
      const oldestKey = this.#sharedAudios.keys().next().value!;
      const oldest = this.#sharedAudios.get(oldestKey);
      this.#sharedAudios.delete(oldestKey);
      this.#retireAudio(oldest);
    }
    return nextShared;
  }

  async audioPlan(generation: string, requestSignal: AbortSignal): Promise<ProgrammeAudioPlan> {
    const value = this.#find(generation);
    const shared = this.#ensureSharedAudio(value);
    const signal = AbortSignal.any([value.controller.signal, shared.controller.signal, requestSignal]);
    signal.throwIfAborted();
    const audio = await shared.audio;
    signal.throwIfAborted();
    if (audio === undefined) return { kind: "silent" };
    return buildWebAudioPlan(audio, (resource) => this.#leaseAudioResource(resource));
  }

  async audioBuffer(generation: string, frame: number, requestSignal: AbortSignal): Promise<Uint8Array | undefined> {
    const value = this.#find(generation);
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition)!;
    const duration = nleCompositionDuration(value.snapshot, composition);
    const shared = this.#ensureSharedAudio(value);
    const signal = AbortSignal.any([value.controller.signal, shared.controller.signal, requestSignal]);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= exactTemporalFrameCount(duration, value.rate)) throw new Error("Studio Programme audio frame is outside the Programme.");
    const audio = await shared.audio;
    signal.throwIfAborted();
    if (audio === undefined) return undefined;
    if (this.mediaTools === undefined) throw new Error("Studio Programme audio playback is unavailable.");
    const { rate } = value;
    const start = studioFrameTime(frame, rate);
    const desired = studioFrameTime(frame + programmeAudioFrames(rate.numerator / rate.denominator), rate);
    const end = compareExactTemporalValues(desired, duration) > 0 ? duration : desired;
    const buffer = shared.buffer ??= openLocalAudioProgramBuffer(audio, this.mediaTools);
    return await buffer.read({ start, end }, signal);
  }

  async sourceFrame(generation: string, key: string, source: string, frame: number, signal: AbortSignal): Promise<Uint8Array> {
    const value = this.#find(generation);
    const window = value.windows.get(key);
    if (window === undefined) throw new Error("Requested preview window is no longer available.");
    signal = AbortSignal.any([signal, value.controller.signal, window.controller.signal]);
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    if (program.videoSources.find(entry => entry.id === source)?.sourceFrames[frame] == null) {
      throw new Error("Studio Programme source has no sample at this frame.");
    }
    const open = this.executor.openSourceFrames;
    if (open === undefined) throw new Error("Studio Programme exact source frames are unavailable.");
    let pendingSources = window.sources;
    if (pendingSources === undefined) {
      pendingSources = open.call(this.executor, program, AbortSignal.any([value.controller.signal, window.controller.signal]))
        .catch(error => {
          if (window.sources === pendingSources) delete window.sources;
          throw error;
        });
      window.sources = pendingSources;
    }
    const reader = await pendingSources;
    return await reader.read(source, frame, signal);
  }
}
