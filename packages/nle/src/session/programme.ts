import { createHash, randomUUID } from "node:crypto";
import type { AudioAutomationTrack, AudioMixdownStore, AudioProgram } from "@hypit/picture-program/audio";
import {
  DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  PictureProgramMaterializer,
  pictureElementId,
  diffPictureProgramState,
  shutterAngleToExactWire,
  temporalOperatorFrameRadius,
  type PictureProgramState,
  type PictureProgram,
  type PictureNodeOverride,
} from "@hypit/picture-program";
import type { PictureFrameExecutor, PictureRenderSegmentStore } from "@hypit/picture-program/video";
import { evenDimension, type MediaProxyProfile, type MediaResource } from "@hypit/media";
import {
  assertLocalAudioProgramExecutable,
  renderAudioProgramBufferLocally,
  type LocalMediaToolchainOptions,
} from "@hypit/render-local/media";
import {
  findNlePictureStack,
  flattenNlePictureTracks,
  indexNleProject,
  isNlePictureBackfaceCulled,
  isNlePictureSpace,
  isNlePictureStack,
  nleCompositionDuration,
  normalizeNlePictureFrame,
  resolveNleProcess,
  type NlePictureFrame,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureStack,
  type NleProject,
} from "../index.js";
import type { NleDraftEdit } from "../surface/index.js";
import {
  NleCompilationCache,
  prepareNleCompilation,
  prepareNleCompositionAudio,
  type NlePicturePlacementPart,
  type NleResolvedPictureProcessEffect,
  type NleTransitionPictureEdgeRoom,
  type PreparedNleCompilation,
} from "../delivery/index.js";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import {
  compareExactTemporalValues,
  exactTemporalFrameCount,
  exactTemporalRational,
  exactTemporalZero,
  rationalToNumber,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { nleStudioPreviewTierScale, previewCanvasDimensions, programmeAudioFrames, programmeAudioSampleRate, programmePictureFrames, programmePictureWindowLimit, type NleStudioPreviewTier, type ProgrammePictureSample } from "./programme-transport.js";
import {
  sharedProjectPrerenderCoordinator,
  type ProjectPrerenderCoordinator,
  type ProjectPrerenderPreference,
} from "./prerender-coordinator.js";
import type {
  NleStudioProgrammeProjection,
  NleStudioPlacementBinding,
  NleStudioProgrammeSourceRendition,
  NleStudioProgrammeStateResponse,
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

export type NleStudioProgrammePrerenderOptions = {
  readonly store?: PictureRenderSegmentStore;
  readonly audioStore?: AudioMixdownStore;
  readonly scope?: string;
  readonly prerender?: ProjectPrerenderPreference;
  readonly onRefreshDocument?: () => void;
};

export type ProgrammeAudioBufferResult =
  | { readonly kind: "wav"; readonly bytes: Uint8Array }
  | { readonly kind: "silent" }
  | { readonly kind: "deferred" };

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

function exactSeconds(value: ExactTemporalValue): number {
  return rationalToNumber(exactTemporalRational(value));
}

const WEBAUDIO_DIRECT_FILE_MAX_BYTES = 32 * 1024 * 1024;
const WEBAUDIO_DIRECT_TOTAL_MAX_BYTES = 64 * 1024 * 1024;

function buildWebAudioPlan(
  program: AudioProgram,
  leaseResource: (resource: MediaResource) => string,
): ProgrammeAudioPlan {
  const durationSec = exactSeconds(program.domain.duration);
  if (!(durationSec > 0)) return { kind: "silent" };
  const cues: ProgrammeWebAudioCue[] = [];
  const countedAddresses = new Set<string>();
  let totalDirectBytes = 0;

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
        const factor = node.program.staticGain;
        if (factor === undefined || !Number.isFinite(factor) || factor < 0) return false;
        return visit(node.inputs.signal!, clipStart, clipEnd, gain * factor, gainTracks, pan, panTrack);
      }
      case "media": {
        // Browser `decodeAudioData` downloads and decodes the entire source file into browser RAM.
        // Restrict direct WebAudio strictly to lightweight pure audio files; video containers and
        // large audio assets stream sliced PCM through Host `server-wav` (`LocalAudioMixdownStore`).
        const { mediaType, size, address } = node.media.resource;
        if (
          !mediaType.startsWith("audio/")
          || typeof size !== "number"
          || !Number.isFinite(size)
          || size > WEBAUDIO_DIRECT_FILE_MAX_BYTES
        ) {
          return false;
        }
        if (!countedAddresses.has(address)) {
          countedAddresses.add(address);
          totalDirectBytes += size;
          if (totalDirectBytes > WEBAUDIO_DIRECT_TOTAL_MAX_BYTES) return false;
        }
        // Browser `decodeAudioData` decodes only the container's default audio track; fall back to server WAV when a non-primary stream is selected.
        const streams = node.media.interpretation.audioStreams;
        if (streams !== undefined && streams.length > 1 && node.media.interpretation.audio !== undefined
          && node.media.interpretation.audio.streamIndex !== streams[0]!.streamIndex) {
          return false;
        }
        // Compose media-level audio clock mapping (must be single-stage, single-piece, unit-rate unwrapped).
        const audioMap = node.media.interpretation.audio?.map;
        let mediaAudioPieceStart = 0;
        let mediaAudioPieceEnd = Infinity;
        let mediaAudioSourceAtStart = 0;
        if (audioMap !== undefined) {
          if (audioMap.stages.length !== 1) return false;
          const aStage = audioMap.stages[0]!;
          if (aStage.posterize !== undefined || aStage.pieces.length !== 1) return false;
          const aPiece = aStage.pieces[0]!;
          if (!("rate" in aPiece) || aPiece.wrap !== undefined
            || aPiece.rate.numerator !== aPiece.rate.denominator) {
            return false;
          }
          mediaAudioPieceStart = exactSeconds(aPiece.target.start);
          mediaAudioPieceEnd = exactSeconds(aPiece.target.end);
          mediaAudioSourceAtStart = exactSeconds(aPiece.sourceAtStart);
        }
        if (node.mapping.stages.length !== 1) return false;
        const stage = node.mapping.stages[0]!;
        if (stage.posterize !== undefined || stage.pieces.length !== 1) return false;
        const piece = stage.pieces[0]!;
        // WebAudio `playbackRate` pitch-shifts retimed audio; route any non-1x audio through Host `atempo`
        // (`LocalAudioMixdownStore`) so interactive preview matches delivered pitch and timing identically.
        if (!("rate" in piece) || piece.wrap !== undefined || piece.rate.numerator !== piece.rate.denominator) {
          return false;
        }
        const baseStart = exactSeconds(node.targetStart);
        const targetStart = baseStart + exactSeconds(node.targetRange.start);
        const targetEnd = baseStart + exactSeconds(node.targetRange.end);
        const pieceStart = baseStart + exactSeconds(piece.target.start);
        const pieceEnd = baseStart + exactSeconds(piece.target.end);
        let rangeStart = Math.max(clipStart, targetStart, pieceStart);
        let rangeEnd = Math.min(clipEnd, targetEnd, pieceEnd);
        if (rangeEnd <= rangeStart) return true;
        const pieceSourceAtStart = exactSeconds(piece.sourceAtStart);
        if (audioMap !== undefined) {
          // Intersect target range with media-domain coverage `[mediaAudioPieceStart, mediaAudioPieceEnd]`.
          const validStart = pieceStart + (mediaAudioPieceStart - pieceSourceAtStart);
          const validEnd = pieceStart + (mediaAudioPieceEnd - pieceSourceAtStart);
          rangeStart = Math.max(rangeStart, validStart);
          rangeEnd = Math.min(rangeEnd, validEnd);
          if (rangeEnd <= rangeStart) return true;
        }
        const mediaTimeAtRangeStart = pieceSourceAtStart + (rangeStart - pieceStart);
        const sourceOffsetSec = mediaAudioSourceAtStart + (mediaTimeAtRangeStart - mediaAudioPieceStart);
        if (sourceOffsetSec < -1e-4) return false;
        if (gain > 1e-6) {
          cues.push({
            url: leaseResource(node.media.resource),
            startSec: rangeStart,
            endSec: rangeEnd,
            sourceOffsetSec: Math.max(0, sourceOffsetSec),
            playbackRate: 1,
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
  readonly clientId?: string;
  readonly controller: AbortController;
  readonly placementElements: Map<string, (NlePicturePlacementPart & { readonly element: string })[]>;
  program?: Promise<PictureProgram>;
  compiledProgram?: PictureProgram;
  prepared?: PreparedNleCompilation;
  state?: Promise<PictureProgramState>;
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
  readonly files: ProjectFileReads;
  readonly controller: AbortController;
  readonly audio: ReturnType<typeof prepareNleCompositionAudio>;
};

const programmeRecentLimit = 8;
const programmeRecentDraftLimit = 8;
const programmeAudioCacheLimit = 4;

function audioSpaceSnapshots(layers: readonly NlePictureLayer[], outerStacks: readonly unknown[] = []): unknown[] {
  const omit = <T extends { readonly name?: string }>(value: T) => {
    const { name: _name, ...rest } = value;
    return rest;
  };
  const stripLayer = (layer: NlePictureLayer): unknown => isNlePictureStack(layer)
    ? { ...omit(layer), tracks: layer.tracks.map(stripLayer) }
    : isNlePictureSpace(layer)
      ? {
          ...omit(layer),
          ...(layer.camera === undefined ? {} : { camera: { ...omit(layer.camera), items: layer.camera.items.map(omit) } }),
          tracks: layer.tracks.map(stripLayer),
        }
      : { ...omit(layer), items: layer.items.map(omit) };
  const result: unknown[] = [];
  for (const layer of layers) {
    if (isNlePictureSpace(layer)) {
      result.push({ outerStacks, space: stripLayer(layer) });
      continue;
    }
    if (isNlePictureStack(layer)) {
      const stackCtx = {
        id: layer.id,
        enabled: layer.enabled,
        ...(layer.transform === undefined ? {} : { transform: layer.transform }),
        ...(layer.animations === undefined ? {} : { animations: layer.animations }),
      };
      result.push(...audioSpaceSnapshots(layer.tracks, [...outerStacks, stackCtx]));
    }
  }
  return result;
}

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
          ...(item.source === "media" ? { asset: item.asset, ...(item.audioStream === undefined ? {} : { audioStream: item.audioStream }) } : {}),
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
    const values = composition.values?.map(({ name: _name, ...rest }) => rest);
    const rigs = composition.picture.rigs?.map(({ name: _name, items, ...rest }) => ({
      ...rest,
      items: items.map(({ name: _itemName, ...itemRest }) => itemRest),
    }));
    const spaces = audioSpaceSnapshots(composition.picture.tracks);
    return {
      id,
      duration: nleCompositionDuration(project, composition),
      ...(values === undefined ? {} : { values }),
      ...(rigs === undefined || rigs.length === 0 ? {} : { rigs }),
      ...(spaces.length === 0 ? {} : { spaces, canvas: composition.picture.canvas }),
      tracks,
      audioBuses: composition.audio.buses,
      audioCrossfades,
    };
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
  const dims = previewCanvasDimensions(source, tier);
  return {
    width: dims.width,
    height: dims.height,
    background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  };
}

/** Scale a Composition canvas so its longest edge does not exceed the given extent. */
export function previewCanvasExtent(source: { readonly width: number; readonly height: number }, maximumEdge: number) {
  return previewCanvasAtScale(source, Math.min(1, maximumEdge / Math.max(source.width, source.height)));
}

function previewCanvasAtScale(source: { readonly width: number; readonly height: number }, scale: number) {
  const maxWidth = evenDimension(source.width, { rounding: "floor" });
  const maxHeight = evenDimension(source.height, { rounding: "floor" });
  const boundedScale = Math.min(1, Math.max(0, scale));
  return {
    width: Math.min(maxWidth, evenDimension(source.width * boundedScale, { rounding: "floor" })),
    height: Math.min(maxHeight, evenDimension(source.height * boundedScale, { rounding: "floor" })),
    background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  };
}

const PREVIEW_PROXY_MAX_GOP_FRAMES = 60;

/**
 * Preview Media never displays larger than the Composition canvas and stays rapidly scrubbable,
 * so the canvas extent plus a bounded keyframe interval define the preview proxy profile.
 */
export function previewMediaProfile(canvas: { readonly width: number; readonly height: number }): MediaProxyProfile {
  return {
    id: `preview-${canvas.width}x${canvas.height}`,
    maxWidth: canvas.width,
    maxHeight: canvas.height,
    maxGopFrames: PREVIEW_PROXY_MAX_GOP_FRAMES,
  };
}

type ResolvedRenditions = {
  readonly sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
};

function reachesNodeThroughPixelOps(
  nodes: PictureProgram["document"]["compositor"]["nodes"],
  startId: string,
  targetId: string,
): boolean {
  let cursor: string | undefined = startId;
  for (let steps = 0; steps < 32 && cursor !== undefined; steps += 1) {
    if (cursor === targetId) return true;
    const node: PictureProgram["document"]["compositor"]["nodes"][string] | undefined = nodes[cursor];
    if (node === undefined) return false;
    if (node.kind === "remap" || node.kind === "crop" || node.kind === "rgb-transfer") {
      cursor = node.input;
    } else {
      return false;
    }
  }
  return false;
}

function programmePresentation(
  value: Programme,
  program: PictureProgram,
  window: PictureWindow,
  tier: NleStudioPreviewTier,
  renditions: ResolvedRenditions,
  draft: boolean,
) {
  const placements: NleStudioPlacementBinding[] = [];
  const { width, height } = program.canvas;
  const lookAhead = Math.max(1, Math.ceil(2 * program.frameRate.numerator / program.frameRate.denominator));
  const samples: ProgrammePictureSample[] = [];
  const activeComp = value.snapshot.compositions.find(entry => entry.id === value.projection.composition);
  const itemFrames = new Map<string, NlePictureFrame>();
  const presentItems = new Map<string, NlePicturePresentItem>();
  if (activeComp !== undefined) {
    for (const track of flattenNlePictureTracks(activeComp.picture.tracks)) {
      for (const item of track.items) {
        if (item.kind === "present") {
          itemFrames.set(item.id, normalizeNlePictureFrame(item.picture.frame));
          presentItems.set(item.id, item);
        }
      }
    }
  }
  const nodes = program.document.compositor.nodes;
  for (const [item, parts] of window.placementElements) {
    const fits = parts.filter((part): part is Extract<typeof part, { readonly kind: "fit" }> => part.kind === "fit");
    const fit = fits[0];
    if (fit === undefined) continue;
    samples.push([item, { width: fit.sample.width, height: fit.sample.height }]);
    if (draft || fits.length !== 1) continue;
    const positions = parts.filter(part => part.kind === "position");
    const crops = parts.filter(part => part.kind === "crop");
    const composites = parts.filter(part => part.kind === "composite");
    const opacities = parts.filter(part => part.kind === "opacity");
    const processes = parts.filter(part => part.kind === "process");
    if (positions.length !== 1 || crops.length > 1 || composites.length > 1 || opacities.length > 1) continue;
    const placed = pictureElementId(positions[0]!.element);
    const fitted = pictureElementId(fit.element);
    const clip = crops[0] === undefined ? undefined : pictureElementId(crops[0]!.element);
    const compositeId = composites[0] === undefined ? undefined : pictureElementId(composites[0]!.element);
    const opacityAnimId = opacities[0] === undefined ? undefined : pictureElementId(opacities[0]!.element);
    const pose = nodes[placed];
    if (nodes[fitted]?.kind !== "remap" || (pose?.kind !== "remap" && pose?.kind !== "spatial")) continue;
    if (clip !== undefined) {
      const cropNode = nodes[clip];
      if (cropNode?.kind !== "crop" || cropNode.input !== fitted) continue;
    }
    const allPixelWise = processes.every(proc => nodes[pictureElementId(proc.element)]?.kind === "rgb-transfer");
    const fitEditable = allPixelWise && reachesNodeThroughPixelOps(nodes, pose.input, clip ?? fitted);
    let opacityNode: string;
    let opacityKind: NleStudioPlacementBinding["opacityKind"];
    if (opacityAnimId !== undefined && nodes[opacityAnimId]?.kind === "spatial") {
      opacityNode = opacityAnimId;
      opacityKind = "spatial";
    } else if (compositeId !== undefined && nodes[compositeId]?.kind === "box") {
      opacityNode = compositeId;
      opacityKind = "box";
    } else {
      opacityNode = placed;
      opacityKind = pose.kind;
    }
    const frame = itemFrames.get(item);
    const presentItem = presentItems.get(item);
    const poseHasEvaluator = pose.kind === "spatial"
      && (pose.builtinEvaluator !== undefined || pose.evaluate !== undefined);
    const initiallyCulled = presentItem !== undefined
      && frame !== undefined
      && isNlePictureBackfaceCulled(presentItem.picture.transform, frame, program.canvas);
    if (initiallyCulled && (
      poseHasEvaluator
      || presentItem.picture.motionBlur !== undefined
      || (presentItem.picture.blendMode !== undefined && presentItem.picture.blendMode !== "normal")
    )) {
      continue;
    }
    placements.push({
      item,
      position: placed,
      positionKind: pose.kind,
      fit: fitted,
      fitEditable,
      baseWidth: frame?.width ?? fit.sample.width,
      baseHeight: frame?.height ?? fit.sample.height,
      ...(clip === undefined ? {} : { clip }),
      opacityNode,
      opacityKind,
      sample: fit.sample,
    });
  }
  return {
    width, height,
    background: program.canvas.background,
    fps: program.frameRate.numerator / program.frameRate.denominator,
    density: nleStudioPreviewTierScale[tier],
    draft,
    sourceRenditions: renditions.sourceRenditions,
    lookAhead, samples, placements, window: window.key, start: window.start, end: window.end, frameCount: window.frameCount,
  };
}

function findPictureItemInComposition(project: NleProject, compositionId: string, itemId: string): NlePictureItem | undefined {
  const composition = project.compositions.find(entry => entry.id === compositionId);
  if (composition === undefined) return undefined;
  for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
    for (const item of track.items) {
      if (item.id === itemId) return item;
    }
  }
  return undefined;
}

function stripProcessParameters(process: NlePictureProcess): Record<string, unknown> {
  const { parameters: _p, parameterRefs: _r, ...rest } = process;
  return rest;
}

function stripItemProcesses(item: NlePictureItem): Record<string, unknown> {
  if (item.kind === "adjust") {
    const { processes: _p, ...rest } = item;
    return rest;
  }
  const { processes: _p, ...pictureRest } = item.picture;
  return { ...item, picture: pictureRest };
}

function stripStackProcesses(stack: Extract<NlePictureStack, { readonly isolate: true }>): Record<string, unknown> {
  const { processes: _p, ...rest } = stack;
  return rest;
}

function effectToNodeOverride(
  program: PictureProgram,
  nodeId: string,
  installedNode: PictureProgram["document"]["compositor"]["nodes"][string] | undefined,
  beforeEffect: NleResolvedPictureProcessEffect,
  afterEffect: NleResolvedPictureProcessEffect,
): PictureNodeOverride | undefined {
  if (installedNode === undefined) return undefined;
  if (installedNode.kind === "rgb-transfer" && "rgbTransfer" in beforeEffect && "rgbTransfer" in afterEffect) {
    const baseTransfer = program.document.transfers[installedNode.transfer];
    const beforeT = beforeEffect.rgbTransfer;
    const afterT = afterEffect.rgbTransfer;
    if ((baseTransfer?.lut !== undefined) !== (afterT.lut !== undefined)) return undefined;
    if (beforeT.lut?.table !== afterT.lut?.table) return undefined;
    if (installedNode.evaluate !== undefined || installedNode.builtinEvaluator !== undefined || installedNode.animatedParams !== undefined) {
      if (installedNode.evaluate !== undefined) {
        return undefined;
      }
      const anim = installedNode.animatedStages;
      if (installedNode.builtinEvaluator !== undefined && anim === undefined) {
        return undefined;
      }
      const patch: {
        linear?: typeof afterT.linear | null;
        correction?: typeof afterT.correction | null;
        detail?: typeof afterT.detail | null;
        lutAmount?: number;
      } = {};
      if (JSON.stringify(afterT.linear ?? null) !== JSON.stringify(beforeT.linear ?? null)) {
        if (anim?.linear) return undefined;
        patch.linear = afterT.linear ?? null;
      }
      if (JSON.stringify(afterT.correction ?? null) !== JSON.stringify(beforeT.correction ?? null)) {
        if (anim?.correction) return undefined;
        patch.correction = afterT.correction ?? null;
      }
      if (JSON.stringify(afterT.detail ?? null) !== JSON.stringify(beforeT.detail ?? null)) {
        if (anim?.detail) return undefined;
        patch.detail = afterT.detail ?? null;
      }
      if (afterT.lut !== undefined && afterT.lut.amount !== beforeT.lut?.amount) {
        if (anim?.lutAmount) return undefined;
        patch.lutAmount = afterT.lut.amount;
      }
      return { node: nodeId, kind: "rgb-transfer", ...patch };
    }
    return {
      node: nodeId,
      kind: "rgb-transfer",
      linear: afterT.linear ?? null,
      correction: afterT.correction ?? null,
      detail: afterT.detail ?? null,
      ...(afterT.lut === undefined ? {} : { lutAmount: afterT.lut.amount }),
    };
  }
  if (installedNode.kind === "blur" && "blur" in beforeEffect && "blur" in afterEffect) {
    if (installedNode.radiusParam !== undefined || installedNode.animatedParams !== undefined) return undefined;
    return { node: nodeId, kind: "blur", radius: afterEffect.blur.radius, outset: afterEffect.blur.outset ?? null };
  }
  if (installedNode.kind === "border" && "border" in beforeEffect && "border" in afterEffect) {
    const patch: { color?: readonly [number, number, number]; width?: number } = {};
    if (JSON.stringify(afterEffect.border.color) !== JSON.stringify(beforeEffect.border.color)) {
      if (installedNode.colorParam !== undefined) return undefined;
      patch.color = afterEffect.border.color;
    }
    if (afterEffect.border.width !== beforeEffect.border.width) {
      if (installedNode.widthParam !== undefined) return undefined;
      patch.width = afterEffect.border.width;
    }
    return { node: nodeId, kind: "border", ...patch };
  }
  if (installedNode.kind === "shadow" && "shadow" in beforeEffect && "shadow" in afterEffect) {
    const patch: {
      color?: readonly [number, number, number];
      opacity?: number;
      offset?: readonly [number, number];
      blur?: number;
      outset?: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
    } = {};
    if (JSON.stringify(afterEffect.shadow.color) !== JSON.stringify(beforeEffect.shadow.color)) {
      if (installedNode.colorParam !== undefined) return undefined;
      patch.color = afterEffect.shadow.color;
    }
    if (afterEffect.shadow.opacity !== beforeEffect.shadow.opacity) {
      if (installedNode.opacityParam !== undefined) return undefined;
      patch.opacity = afterEffect.shadow.opacity;
    }
    if (JSON.stringify(afterEffect.shadow.offset) !== JSON.stringify(beforeEffect.shadow.offset)) {
      if (
        installedNode.offsetParam !== undefined
        || installedNode.offsetXParam !== undefined
        || installedNode.offsetYParam !== undefined
      ) return undefined;
      patch.offset = afterEffect.shadow.offset;
    }
    if (afterEffect.shadow.blur !== beforeEffect.shadow.blur) {
      if (installedNode.blurParam !== undefined) return undefined;
      patch.blur = afterEffect.shadow.blur;
    }
    if (JSON.stringify(afterEffect.shadow.outset ?? null) !== JSON.stringify(beforeEffect.shadow.outset ?? null)) {
      if (installedNode.animatedParams !== undefined && Object.keys(installedNode.animatedParams).length > 0) return undefined;
      if (afterEffect.shadow.outset !== undefined) patch.outset = afterEffect.shadow.outset;
    }
    return { node: nodeId, kind: "shadow", ...patch };
  }
  if (installedNode.kind === "spatial" && "spatial" in afterEffect && afterEffect.spatial.state !== undefined) {
    if (
      installedNode.evaluate !== undefined
      || installedNode.builtinEvaluator !== undefined
      || installedNode.clipRadiusParam !== undefined
      || installedNode.animatedParams !== undefined
    ) {
      return undefined;
    }
    const state = afterEffect.spatial.state;
    return {
      node: nodeId,
      kind: "spatial",
      transform: state.transform ?? null,
      opacity: state.opacity ?? null,
      clip: state.clip === "reference" ? "reference" : null,
      clipRadius: state.clipRadius ?? 0,
    };
  }
  if (installedNode.kind === "shader" && "shader" in beforeEffect && "shader" in afterEffect) {
    const beforeS = beforeEffect.shader;
    const afterS = afterEffect.shader;
    if (afterS.uniforms === undefined) return undefined;
    if (beforeS.evaluate !== afterS.evaluate || JSON.stringify(beforeS.data ?? null) !== JSON.stringify(afterS.data ?? null)) return undefined;
    if (beforeS.precision !== afterS.precision) return undefined;
    if ((beforeS.workingColorSpace ?? "inherit") !== (afterS.workingColorSpace ?? "inherit")) return undefined;
    if (JSON.stringify(beforeS.inputEncodings ?? null) !== JSON.stringify(afterS.inputEncodings ?? null)) return undefined;
    if (JSON.stringify(beforeS.uniformBindings ?? null) !== JSON.stringify(afterS.uniformBindings ?? null)) return undefined;
    const stripOutset = (sp: typeof beforeS.spatial) => {
      if (sp === undefined || sp === "render") return sp;
      const { outset: _o, ...rest } = sp;
      return Object.keys(rest).length > 0 ? rest : undefined;
    };
    const outsetOf = (sp: typeof beforeS.spatial) =>
      (sp && sp !== "render" ? sp.outset ?? null : null);
    if (JSON.stringify(stripOutset(beforeS.spatial) ?? null) !== JSON.stringify(stripOutset(afterS.spatial) ?? null)) {
      return undefined;
    }
    const beforeOutset = outsetOf(beforeS.spatial);
    const afterOutset = outsetOf(afterS.spatial);
    const outsetChanged = JSON.stringify(beforeOutset) !== JSON.stringify(afterOutset);
    const marginChanged = JSON.stringify(beforeS.inputMargin ?? null) !== JSON.stringify(afterS.inputMargin ?? null);
    if ((outsetChanged || marginChanged) && installedNode.animatedParams !== undefined && Object.keys(installedNode.animatedParams).length > 0) {
      return undefined;
    }
    if (JSON.stringify(beforeS.temporalInputs ?? null) !== JSON.stringify(afterS.temporalInputs ?? null)) return undefined;
    if (JSON.stringify(beforeS.aovInputs ?? null) !== JSON.stringify(afterS.aovInputs ?? null)) return undefined;
    if (JSON.stringify(beforeS.feedback ?? null) !== JSON.stringify(afterS.feedback ?? null)) return undefined;
    if (JSON.stringify(beforeS.bypassWhen ?? null) !== JSON.stringify(afterS.bypassWhen ?? null)) return undefined;
    if (JSON.stringify(beforeS.optionalInputs ?? null) !== JSON.stringify(afterS.optionalInputs ?? null)) return undefined;
    if (JSON.stringify(beforeEffect.mediaInputs ?? null) !== JSON.stringify(afterEffect.mediaInputs ?? null)) return undefined;
    if (installedNode.passes.length !== afterS.passes.length) return undefined;
    const shaders = program.document.compositor.shaders;
    for (let i = 0; i < afterS.passes.length; i += 1) {
      const installedPass = installedNode.passes[i]!;
      const nextPass = afterS.passes[i]!;
      if (shaders[installedPass.shader] !== nextPass.fragment) return undefined;
      if (JSON.stringify(installedPass.inputs) !== JSON.stringify(nextPass.inputs)) return undefined;
      if (JSON.stringify(installedPass.samplers ?? null) !== JSON.stringify(nextPass.samplers ?? null)) return undefined;
      if (JSON.stringify(installedPass.uniforms ?? null) !== JSON.stringify(nextPass.uniforms ?? null)) return undefined;
      if ((installedPass.scale ?? 1) !== (nextPass.scale ?? 1)) return undefined;
      if (installedPass.precision !== nextPass.precision) return undefined;
      if ((installedPass.mipmapped ?? false) !== (nextPass.mipmapped ?? false)) return undefined;
      if (JSON.stringify(installedPass.outset ?? null) !== JSON.stringify(nextPass.outset ?? null)) return undefined;
    }
    const spatialPatch = {
      ...(outsetChanged ? { outset: afterOutset } : {}),
      ...(marginChanged ? { inputMargin: afterS.inputMargin ?? null } : {}),
    };
    if (installedNode.evaluate !== undefined || installedNode.uniformBindings !== undefined || installedNode.animatedParams !== undefined) {
      const changed: Record<string, (typeof afterS.uniforms)[string]> = {};
      for (const [key, val] of Object.entries(afterS.uniforms)) {
        if (JSON.stringify(val) !== JSON.stringify(beforeS.uniforms?.[key])) {
          if (installedNode.uniformBindings?.[key] !== undefined) return undefined;
          changed[key] = val;
        }
      }
      return { node: nodeId, kind: "shader", uniforms: changed, ...spatialPatch };
    }
    return { node: nodeId, kind: "shader", uniforms: afterS.uniforms, ...spatialPatch };
  }
  return undefined;
}

/** One Studio session's Picture state and Dedicated Web Worker handoff to the browser. */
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
  readonly #resources = new Map<string, { resource: MediaResource; owners: Set<PictureWindow | SharedAudio> }>();
  #revision = 0;
  readonly #viewportId = randomUUID();
  readonly #compilationCache: NleCompilationCache;
  readonly #observedTemporalDemand = new Map<string, { readonly beforeFrames: number; readonly afterFrames: number }>();
  readonly segments: ProjectPrerenderCoordinator;
  readonly #onRefreshDocument: (() => void) | undefined;
  #materializer = new PictureProgramMaterializer();
  #fileCheck: ReturnType<typeof setTimeout> | undefined;
  readonly #retiring = new Set<Promise<unknown>>();

  constructor(readonly host: ProjectHost, readonly documentPath: string, readonly executor: PictureFrameExecutor,
    readonly mediaTools?: LocalMediaToolchainOptions, readonly onInputsChanged?: () => void,
    readonly onProxyReady?: () => void, prerenderOptions?: NleStudioProgrammePrerenderOptions) {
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

  #leaseResource(window: PictureWindow, resource: MediaResource): string {
    if (resource.address.startsWith("hypit-opfs://")) return resource.address;
    const version = this.host.files.resourceVersion(resource.address);
    if (version === undefined) throw new Error(`Preview resource is unavailable: ${resource.address}.`);
    const key = createHash("sha256").update(JSON.stringify([resource, version])).digest("hex");
    const entry = this.#resources.get(key) ?? { resource, owners: new Set<PictureWindow>() };
    entry.owners.add(window);
    this.#resources.set(key, entry);
    return `../../programme-assets/${key}`;
  }

  async #resolveRenditions(value: Programme, program: PictureProgram, window: PictureWindow): Promise<ResolvedRenditions> {
    const renditions = this.host.assets.renditions;
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition);
    const profile = composition === undefined ? undefined : previewMediaProfile(composition.picture.canvas);
    const sourceRenditions: Record<string, NleStudioProgrammeSourceRendition> = {};
    const signal = AbortSignal.any([value.controller.signal, window.controller.signal]);
    for (const source of program.videoSources) {
      if (source.assetPath !== undefined) value.usedMedia.add(source.assetPath);
      if (source.resource.address.startsWith("hypit-opfs://")) {
        sourceRenditions[source.id] = {
          url: source.resource.address,
          transport: "container-stream",
          streamIndex: source.streamIndex,
          presentationStart: source.presentationStart,
          interpretation: source.interpretation,
          ...(source.packedAlpha === undefined ? {} : { packedAlpha: source.packedAlpha }),
        };
        continue;
      }
      if (source.packedAlpha !== undefined) {
        sourceRenditions[source.id] = {
          url: this.#leaseResource(window, source.resource),
          transport: "container-stream",
          streamIndex: source.streamIndex,
          presentationStart: source.presentationStart,
          interpretation: source.interpretation,
          packedAlpha: source.packedAlpha,
        };
        continue;
      }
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
          streamIndex: resolved.streamIndex,
          presentationStart: resolved.presentationStart,
          interpretation: resolved.interpretation,
          ...(resolved.packedAlpha === undefined ? {} : { packedAlpha: resolved.packedAlpha }),
          ...(resolved.origin === "proxy" ? { proxy: true } : {}),
        };
      } else {
        sourceRenditions[source.id] = {
          url: this.#leaseResource(window, source.resource),
          transport: "container-stream",
          streamIndex: source.streamIndex,
          presentationStart: source.presentationStart,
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
        && candidate !== this.#installed
        && candidate !== this.#installing
        && !this.#isPendingInstallation(candidate),
      );
      if (oldest === undefined) break;
      this.#recent.delete(oldest.projection.generation);
      this.#retire(oldest);
      count -= 1;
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
    while (this.#pendingInstallations.size > 4) {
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
    for (const [key, entry] of this.#resources) {
      entry.owners.delete(value);
      if (entry.owners.size === 0) this.#resources.delete(key);
    }
    const closed = Promise.allSettled([value.audio]);
    this.#retiring.add(closed);
    void closed.finally(() => this.#retiring.delete(closed)).catch(() => undefined);
  }

  select(key: string, composition: string, snapshot: NleProject, rate: TemporalRate, revision: string,
    draft?: import("@hypit/nle/surface").NleDraftProjection, tier: NleStudioPreviewTier = "full"): NleStudioProgrammeProjection {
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
    const refreshMetadata = (entry: Programme, bumpRevision: boolean): NleStudioProgrammeProjection => {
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
      generation, composition, revision, contentRevision: ++this.#revision, tier,
      proxyGeneration: this.#proxyGeneration,
      ...(draft === undefined ? {} : { draft }), document: `api/programme/${generation}/state.json`,
    };
    const nextProgramme: Programme = {
      key, revision: this.#revision, projection, snapshot, rate, tier,
      controller: new AbortController(), files: new ProjectFileReads(this.host.files), windows: new Map(),
      usedMedia: new Set(indexNleProject(snapshot).assetPaths()), resolvedMedia: new Map(),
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
    const retiring = new Set([this.#current, ...this.#recent.values(), this.#active, this.#installed, this.#installing,
      ...this.#pendingInstallations.values()]);
    this.#installed = undefined; this.#installing = undefined;
    this.#installedWindow = undefined; this.#installingWindow = undefined;
    this.#pendingInstallations.clear();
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
      this.#remember(previousActive);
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

  #compile(value: Programme): Promise<PreparedNleCompilation> {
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
        Math.max(0, Math.floor(studioFramePosition(items.get(transition.incoming)!.item.start, value.rate)))))].sort((a,b) => a-b);
    const pending = prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: files, pictureOnly: true, includeWarnings: false, cache: this.#compilationCache,
      pictureDemand: { frameRate: value.rate, frames },
    }).catch(error => {
      if (value.compilation === pending) delete value.compilation;
      throw error;
    }).finally(() => this.#watchInputs(value));
    value.compilation = pending;
    return pending;
  }

  #window(value: Programme, frame: number, clientId?: string): PictureWindow {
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
    for (const [key, entry] of this.#resources) {
      entry.owners.delete(window); if (entry.owners.size === 0) this.#resources.delete(key);
    }
  }

  #estimateTemporalDemandWindow(
    snapshot: NleProject,
    compositionId: string,
    rate: { readonly numerator: number; readonly denominator: number },
  ): { readonly beforeFrames: number; readonly afterFrames: number } | undefined {
    let beforeFrames = 0;
    let afterFrames = 0;
    const visited = new Set<string>();
    const bump = (b: number, a: number): void => {
      if (b > beforeFrames) beforeFrames = b;
      if (a > afterFrames) afterFrames = a;
    };
    const observed = this.#observedTemporalDemand.get(`${compositionId}@${rate.numerator}/${rate.denominator}`);
    if (observed !== undefined) {
      bump(observed.beforeFrames, observed.afterFrames);
    }
    const bumpMotionBlur = (motionBlur: { readonly shutterAngle?: number } | undefined): void => {
      if (motionBlur === undefined) return;
      const angle = typeof motionBlur.shutterAngle === "number" && Number.isFinite(motionBlur.shutterAngle) && motionBlur.shutterAngle > 0
        ? motionBlur.shutterAngle
        : 180;
      const rad = temporalOperatorFrameRadius({
        kind: "temporal",
        semantics: "shutter",
        samples: 2,
        span: { kind: "frame", frames: shutterAngleToExactWire(angle) },
      }, rate);
      bump(Math.ceil(rad.back), Math.ceil(rad.fwd));
    };
    const walkLayers = (layers: readonly NlePictureLayer[]): void => {
      for (const layer of layers) {
        if (!layer.enabled) continue;
        if (isNlePictureStack(layer)) {
          if (layer.isolate) {
            bumpMotionBlur(layer.motionBlur);
          }
          walkLayers(layer.tracks);
        } else if (isNlePictureSpace(layer)) {
          bumpMotionBlur(layer.motionBlur);
          walkLayers(layer.tracks);
        } else {
          for (const item of layer.items) {
            if (!item.enabled || item.kind === "adjust") continue;
            bumpMotionBlur(item.picture.motionBlur);
            if (item.source === "composition") walkComposition(item.composition);
          }
        }
      }
    };
    const walkComposition = (id: string): void => {
      if (visited.has(id)) return;
      visited.add(id);
      const comp = snapshot.compositions.find(entry => entry.id === id);
      if (comp === undefined) return;
      walkLayers(comp.picture.tracks);
      for (const sig of comp.picture.signals ?? []) {
        if (!sig.enabled) continue;
        for (const item of sig.items) {
          if (!item.enabled) continue;
          bumpMotionBlur(item.picture.motionBlur);
          if (item.source === "composition") walkComposition(item.composition);
        }
      }
    };
    walkComposition(compositionId);
    beforeFrames = Math.min(600, beforeFrames);
    afterFrames = Math.min(600, afterFrames);
    return beforeFrames > 0 || afterFrames > 0 ? { beforeFrames, afterFrames } : undefined;
  }

  #prepare(value: Programme, window: PictureWindow): Promise<PictureProgram> {
    if (window.program !== undefined) return window.program;
    const { snapshot, rate, projection: { composition } } = value;
    const signal = AbortSignal.any([value.controller.signal, window.controller.signal]);
    // The endpoint sample closes playback velocity at the last presented frame. It is
    // preparation lookahead, not an additional frame in the window's visible coverage.
    const sampleEnd = Math.min(window.frameCount, window.end + 1);
    const baseFrames = Array.from({ length: sampleEnd - window.start }, (_, index) => window.start + index);
    const demandWindow = this.#estimateTemporalDemandWindow(snapshot, composition, rate);
    const demandedMin = Math.max(0, window.start - (demandWindow?.beforeFrames ?? 0));
    const demandedMax = Math.min(window.frameCount - 1, (sampleEnd - 1) + (demandWindow?.afterFrames ?? 0));
    const demandCacheKey = `${composition}@${rate.numerator}/${rate.denominator}`;
    // Always compile against full Composition logical extent; preview tier scales sampling density at runtime.
    const canvas = previewCanvas(snapshot.compositions.find(entry => entry.id === composition)!.picture.canvas, "full");
    const pending = prepareNleCompilation({
      host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: value.files,
      pictureOnly: true, includeWarnings: false,
      pictureDemand: { frameRate: rate, frames: baseFrames, ...(demandWindow === undefined ? {} : { window: demandWindow }) },
      cache: this.#compilationCache,
    }).then(async initialCompilation => {
      signal.throwIfAborted();
      let compilation = initialCompilation;
      const discovered = compilation.temporalSupportRadius(rate);
      if (discovered.back > 0 || discovered.fwd > 0) {
        this.#observedTemporalDemand.set(demandCacheKey, {
          beforeFrames: Math.min(600, discovered.back),
          afterFrames: Math.min(600, discovered.fwd),
        });
      } else {
        this.#observedTemporalDemand.delete(demandCacheKey);
      }
      let supportFrames = compilation.expandTemporalFrames(rate, baseFrames);
      const needsWiderDemand = supportFrames.length > 0
        && (supportFrames[0]! < demandedMin || supportFrames[supportFrames.length - 1]! > demandedMax);
      if (needsWiderDemand) {
        compilation = await prepareNleCompilation({
          host: this.host, document: this.documentPath, snapshot, composition, signal, fileReads: value.files,
          pictureOnly: true, includeWarnings: false,
          pictureDemand: { frameRate: rate, frames: supportFrames },
          cache: this.#compilationCache,
        });
        signal.throwIfAborted();
        const refined = compilation.temporalSupportRadius(rate);
        if (refined.back > 0 || refined.fwd > 0) {
          this.#observedTemporalDemand.set(demandCacheKey, {
            beforeFrames: Math.min(600, refined.back),
            afterFrames: Math.min(600, refined.fwd),
          });
        } else {
          this.#observedTemporalDemand.delete(demandCacheKey);
        }
        supportFrames = compilation.expandTemporalFrames(rate, baseFrames);
      }
      window.prepared = compilation;
      window.placementElements.clear();
      const compiled = compilation.compilePicture({ frameRate: rate, frames: supportFrames, canvas, onItemPlacement(part, element) {
        const elements = window.placementElements.get(part.item) ?? [];
        elements.push({ ...part, element }); window.placementElements.set(part.item, elements);
      } });
      window.compiledProgram = compiled;
      return compiled;
    }).catch(error => {
      if (window.program === pending) delete window.program;
      throw error;
    }).finally(() => this.#watchInputs(value));
    window.program = pending;
    return pending;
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
    const value = this.#find(generation), window = this.#window(value, frame, clientId);
    this.#installing = value; this.#installingWindow = window;
    this.#trackPendingInstallation(value, window);
    const program = await this.#prepare(value, window);
    value.controller.signal.throwIfAborted();
    const [state, renditions] = await Promise.all([this.#state(value, window), this.#resolveRenditions(value, program, window)]);
    value.controller.signal.throwIfAborted();
    return {
      generation,
      state,
      presentation: programmePresentation(value, program, window, value.tier, renditions, value.projection.draft !== undefined),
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

  #state(value: Programme, window: PictureWindow): Promise<PictureProgramState> {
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

  async update(generation: string, base: string, revision: number, baseWindow: string, frame: number, clientId?: string) {
    const value = this.#find(generation), previous = this.#find(base);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid installed preview revision.");
    const abandoned = this.#installing;
    this.#installing = value;
    if (abandoned !== value && abandoned !== this.#active && abandoned !== this.#current) this.#remember(abandoned);
    const beforeWindow = previous.windows.get(baseWindow);
    if (beforeWindow === undefined) throw new Error("Installed preview window is no longer available.");
    this.#installed = previous;
    this.#installedWindow = beforeWindow;
    const window = this.#window(value, frame, clientId);
    this.#installingWindow = window;
    this.#trackPendingInstallation(value, window);
    const [before, after, program] = await Promise.all([this.#state(previous, beforeWindow), this.#state(value, window), this.#prepare(value, window)]);
    const renditions = await this.#resolveRenditions(value, program, window);
    return { generation, update: diffPictureProgramState(before, after, revision, revision + 1),
      presentation: programmePresentation(value, program, window, value.tier, renditions, value.projection.draft !== undefined) };
  }

  installedGeneration(): string | undefined {
    return this.#installed?.projection.generation;
  }

  installedProjection(): NleStudioProgrammeProjection | undefined {
    return this.#installed?.projection;
  }

  /**
   * Synchronously evaluate single-operator Inspector edits into pure WebGPU `PictureNodeOverride[]`
   * against the currently installed window without allocating a new Programme generation or recompiling.
   */
  tryLiveOverrides(
    candidateProject: NleProject,
    compositionId: string,
    edits: readonly NleDraftEdit[],
  ): { readonly generation: string; readonly overrides: readonly PictureNodeOverride[] } | undefined {
    const installed = this.#installed;
    const window = this.#installedWindow;
    if (installed === undefined || window === undefined) return undefined;
    if (installed.projection.composition !== compositionId) return undefined;
    const program = window.compiledProgram;
    const prepared = window.prepared;
    if (program === undefined || prepared === undefined) return undefined;
    if (edits.length !== 1) return undefined;
    const edit = edits[0]!;
    const nodes = program.document.compositor.nodes;
    const diffProcesses = (
      ownerId: string,
      beforeProcs: readonly NlePictureProcess[],
      afterProcs: readonly NlePictureProcess[],
      scopeFor: (proc: NlePictureProcess) => { readonly id: string; readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue },
    ): readonly PictureNodeOverride[] | undefined => {
      if (beforeProcs.length !== afterProcs.length) return undefined;
      const parts = window.placementElements.get(ownerId) ?? [];
      const overrides: PictureNodeOverride[] = [];
      for (let i = 0; i < afterProcs.length; i += 1) {
        const beforeProc = beforeProcs[i]!;
        const afterProc = afterProcs[i]!;
        if (beforeProc.id !== afterProc.id || beforeProc.enabled !== afterProc.enabled) return undefined;
        if (JSON.stringify(stripProcessParameters(beforeProc)) !== JSON.stringify(stripProcessParameters(afterProc))) return undefined;
        const beforeResolved = resolveNleProcess(installed.snapshot, beforeProc);
        const afterResolved = resolveNleProcess(candidateProject, afterProc);
        if (JSON.stringify(beforeResolved.parameters) === JSON.stringify(afterResolved.parameters)) continue;
        if (!afterProc.enabled) continue;
        const procParts = parts.filter(part => part.kind === "process" && part.process === afterProc.id);
        const nodeIds = [...new Set(procParts.map(part => pictureElementId(part.element)))];
        if (nodeIds.length === 0) return undefined;
        try {
          const beforeEffect = prepared.evaluatePictureOperator(installed.snapshot, scopeFor(beforeProc), beforeProc);
          const afterEffect = prepared.evaluatePictureOperator(candidateProject, scopeFor(afterProc), afterProc);
          for (const nodeId of nodeIds) {
            const override = effectToNodeOverride(program, nodeId, nodes[nodeId], beforeEffect, afterEffect);
            if (override === undefined) return undefined;
            overrides.push(override);
          }
        } catch {
          return undefined;
        }
      }
      return overrides;
    };

    const stackTrackId = edit.kind === "track-inspector.edit"
      ? edit.track
      : (edit.kind === "inspector.curve" || edit.kind === "inspector.wheel") && edit.target.kind === "track"
        ? edit.target.track
        : undefined;
    if (stackTrackId !== undefined) {
      const beforeComp = installed.snapshot.compositions.find(entry => entry.id === compositionId);
      const afterComp = candidateProject.compositions.find(entry => entry.id === compositionId);
      if (beforeComp === undefined || afterComp === undefined) return undefined;
      const beforeStack = findNlePictureStack(beforeComp.picture.tracks, stackTrackId);
      const afterStack = findNlePictureStack(afterComp.picture.tracks, stackTrackId);
      if (beforeStack === undefined || afterStack === undefined || !beforeStack.isolate || !afterStack.isolate) return undefined;
      if (JSON.stringify(stripStackProcesses(beforeStack)) !== JSON.stringify(stripStackProcesses(afterStack))) return undefined;
      const stackScope = { id: afterStack.id, start: exactTemporalZero(), duration: prepared.duration };
      const overrides = diffProcesses(
        afterStack.id,
        beforeStack.processes ?? [],
        afterStack.processes ?? [],
        () => stackScope,
      );
      return overrides === undefined ? undefined : { generation: installed.projection.generation, overrides };
    }

    const itemId = edit.kind === "inspector.edit"
      ? edit.item
      : (edit.kind === "inspector.curve" || edit.kind === "inspector.wheel") && edit.target.kind === "item"
        ? edit.target.item
        : undefined;
    if (itemId === undefined) return undefined;
    const beforeItem = findPictureItemInComposition(installed.snapshot, compositionId, itemId);
    const afterItem = findPictureItemInComposition(candidateProject, compositionId, itemId);
    if (beforeItem === undefined || afterItem === undefined || beforeItem.kind !== afterItem.kind) return undefined;
    if (JSON.stringify(stripItemProcesses(beforeItem)) !== JSON.stringify(stripItemProcesses(afterItem))) return undefined;
    const beforeProcs = beforeItem.kind === "adjust" ? beforeItem.processes : (beforeItem.picture.processes ?? []);
    const afterProcs = afterItem.kind === "adjust" ? afterItem.processes : (afterItem.picture.processes ?? []);
    const overrides = diffProcesses(afterItem.id, beforeProcs, afterProcs, () => afterItem);
    return overrides === undefined ? undefined : { generation: installed.projection.generation, overrides };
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
      this.#remember(previous);
    }
  }

  resourceByKey(key: string): MediaResource {
    const entry = this.#resources.get(key);
    if (entry === undefined) throw new Error("Preview resource is no longer leased.");
    return entry.resource;
  }

  #leaseAudioResource(owner: SharedAudio, resource: MediaResource): string {
    const version = this.host.files.resourceVersion(resource.address);
    if (version === undefined) throw new Error(`Preview audio resource is unavailable: ${resource.address}.`);
    const key = createHash("sha256").update(JSON.stringify([resource, version])).digest("hex");
    const entry = this.#resources.get(key) ?? { resource, owners: new Set<PictureWindow | SharedAudio>() };
    entry.owners.add(owner);
    this.#resources.set(key, entry);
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
    if (audio === undefined) {
      this.segments.syncAudioProgram(value.projection.composition, undefined, this.#viewportId);
      return { kind: "silent" };
    }
    const plan = buildWebAudioPlan(audio, (resource) => this.#leaseAudioResource(shared, resource));
    this.segments.syncAudioProgram(
      value.projection.composition,
      plan.kind === "server-wav" ? audio : undefined,
      this.#viewportId,
    );
    return plan;
  }

  async audioBuffer(
    generation: string,
    frame: number,
    requestSignal: AbortSignal,
    options?: { readonly prewarm?: boolean },
  ): Promise<ProgrammeAudioBufferResult> {
    const value = this.#find(generation);
    const composition = value.snapshot.compositions.find(entry => entry.id === value.projection.composition)!;
    const duration = nleCompositionDuration(value.snapshot, composition);
    const shared = this.#ensureSharedAudio(value);
    const signal = AbortSignal.any([value.controller.signal, shared.controller.signal, requestSignal]);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= exactTemporalFrameCount(duration, value.rate)) throw new Error("Studio Programme audio frame is outside the Programme.");
    const audio = await shared.audio;
    signal.throwIfAborted();
    if (audio === undefined) return { kind: "silent" };
    const { rate } = value;
    const start = studioFrameTime(frame, rate);
    const desired = studioFrameTime(frame + programmeAudioFrames(rate.numerator / rate.denominator), rate);
    const end = compareExactTemporalValues(desired, duration) > 0 ? duration : desired;
    const allowBackgroundPrewarm = this.segments.prerenderEnabled
      && this.segments.isActiveComposition(this.documentPath, value.projection.composition);
    const readMode = options?.prewarm === true
      ? (allowBackgroundPrewarm ? "prewarm" : "cache-only")
      : "demand";
    if (this.segments.audioStore !== undefined) {
      const bytes = await this.segments.audioStore.readWav16Slice(
        this.segments.scope,
        audio,
        { start, end },
        { signal, mode: readMode, allowBackgroundPrewarm },
      );
      if (bytes === undefined) return { kind: "deferred" };
      return { kind: "wav", bytes };
    }
    if (this.mediaTools === undefined) throw new Error("Studio Programme audio playback is unavailable.");
    if (readMode === "cache-only") return { kind: "deferred" };
    const bytes = await renderAudioProgramBufferLocally({
      program: audio,
      range: { start, end },
      tools: this.mediaTools,
      signal,
    });
    return { kind: "wav", bytes };
  }
}
