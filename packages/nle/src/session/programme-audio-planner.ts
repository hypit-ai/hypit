import type { AudioAutomationTrack, AudioProgram } from "@hypit/picture-program/audio";
import type { MediaResource } from "@hypit/media";
import {
  assertLocalAudioProgramExecutable,
  renderAudioProgramBufferLocally,
  type LocalMediaToolchainOptions,
} from "@hypit/render-local/media";
import { ProjectFileReads, type ProjectHost } from "@hypit/project";
import {
  compareExactTemporalValues,
  exactTemporalFrameCount,
  exactTemporalRational,
  rationalToNumber,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import {
  isNlePictureSpace,
  isNlePictureStack,
  nleCompositionDuration,
  type NlePictureLayer,
  type NleProject,
} from "../index.js";
import { prepareNleCompositionAudio } from "../delivery/index.js";
import type { ProjectPrerenderCoordinator } from "./prerender-coordinator.js";
import { programmeAudioFrames, programmeAudioSampleRate } from "./programme-transport.js";
import { studioFrameTime } from "./timeline-time.js";

/**
 * Preview audio planning, WebAudio cue extraction, shared AudioProgram LRU caching,
 * and Host WAV slicing owned cleanly outside `NleStudioProgramme`.
 */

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

export type SharedAudioEntry = {
  readonly files: ProjectFileReads;
  readonly controller: AbortController;
  readonly audio: ReturnType<typeof prepareNleCompositionAudio>;
};

export type ProgrammeAudioTarget = {
  readonly snapshot: NleProject;
  readonly composition: string;
  readonly rate: TemporalRate;
  readonly signal: AbortSignal;
};

const WEBAUDIO_DIRECT_FILE_MAX_BYTES = 32 * 1024 * 1024;
const WEBAUDIO_DIRECT_TOTAL_MAX_BYTES = 64 * 1024 * 1024;
const programmeAudioCacheLimit = 4;

function exactSeconds(value: ExactTemporalValue): number {
  return rationalToNumber(exactTemporalRational(value));
}

export function buildWebAudioPlan(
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

export function audioSignature(project: NleProject, compositionId: string, rate: TemporalRate): string {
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

export class ProgrammeAudioPlanner {
  readonly #sharedAudios = new Map<string, SharedAudioEntry>();

  constructor(private readonly deps: {
    readonly host: ProjectHost;
    readonly documentPath: string;
    readonly viewportId: string;
    readonly segments: ProjectPrerenderCoordinator;
    readonly mediaTools?: LocalMediaToolchainOptions;
    readonly leaseResource: (owner: SharedAudioEntry, resource: MediaResource) => string;
    readonly releaseOwnerResources: (owner: SharedAudioEntry) => void;
    readonly trackRetiring: (promise: Promise<unknown>) => void;
  }) {}

  invalidate(): void {
    for (const shared of this.#sharedAudios.values()) this.#retireAudio(shared);
    this.#sharedAudios.clear();
  }

  #retireAudio(value: SharedAudioEntry | undefined): void {
    if (value === undefined) return;
    value.controller.abort();
    this.deps.releaseOwnerResources(value);
    this.deps.trackRetiring(Promise.allSettled([value.audio]));
  }

  #ensureSharedAudio(target: ProgrammeAudioTarget): SharedAudioEntry {
    const signature = audioSignature(target.snapshot, target.composition, target.rate);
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
    const files = new ProjectFileReads(this.deps.host.files);
    const controller = new AbortController();
    const nextShared: SharedAudioEntry = {
      files,
      controller,
      audio: prepareNleCompositionAudio({
        host: this.deps.host,
        document: this.deps.documentPath,
        snapshot: target.snapshot,
        composition: target.composition,
        fileReads: files,
        signal: controller.signal,
        profile: { sampleRate: programmeAudioSampleRate, channels: 2 },
      }).then(program => {
        if (program !== undefined && this.deps.mediaTools !== undefined) assertLocalAudioProgramExecutable(program);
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

  async audioPlan(target: ProgrammeAudioTarget, requestSignal: AbortSignal): Promise<ProgrammeAudioPlan> {
    const shared = this.#ensureSharedAudio(target);
    const signal = AbortSignal.any([target.signal, shared.controller.signal, requestSignal]);
    signal.throwIfAborted();
    const audio = await shared.audio;
    signal.throwIfAborted();
    if (audio === undefined) {
      this.deps.segments.syncAudioProgram(target.composition, undefined, this.deps.viewportId);
      return { kind: "silent" };
    }
    const plan = buildWebAudioPlan(audio, (resource) => this.deps.leaseResource(shared, resource));
    this.deps.segments.syncAudioProgram(
      target.composition,
      plan.kind === "server-wav" ? audio : undefined,
      this.deps.viewportId,
    );
    return plan;
  }

  async audioBuffer(
    target: ProgrammeAudioTarget,
    frame: number,
    requestSignal: AbortSignal,
    options?: { readonly prewarm?: boolean },
  ): Promise<ProgrammeAudioBufferResult> {
    const composition = target.snapshot.compositions.find(entry => entry.id === target.composition)!;
    const duration = nleCompositionDuration(target.snapshot, composition);
    const shared = this.#ensureSharedAudio(target);
    const signal = AbortSignal.any([target.signal, shared.controller.signal, requestSignal]);
    signal.throwIfAborted();
    if (!Number.isSafeInteger(frame) || frame < 0 || frame >= exactTemporalFrameCount(duration, target.rate)) {
      throw new Error("Studio Programme audio frame is outside the Programme.");
    }
    const audio = await shared.audio;
    signal.throwIfAborted();
    if (audio === undefined) return { kind: "silent" };
    const { rate } = target;
    const start = studioFrameTime(frame, rate);
    const desired = studioFrameTime(frame + programmeAudioFrames(rate.numerator / rate.denominator), rate);
    const end = compareExactTemporalValues(desired, duration) > 0 ? duration : desired;
    const allowBackgroundPrewarm = this.deps.segments.prerenderEnabled
      && this.deps.segments.isActiveComposition(this.deps.documentPath, target.composition);
    const readMode = options?.prewarm === true
      ? (allowBackgroundPrewarm ? "prewarm" : "cache-only")
      : "demand";
    if (this.deps.segments.audioStore !== undefined) {
      const bytes = await this.deps.segments.audioStore.readWav16Slice(
        this.deps.segments.scope,
        audio,
        { start, end },
        { signal, mode: readMode, allowBackgroundPrewarm },
      );
      if (bytes === undefined) return { kind: "deferred" };
      return { kind: "wav", bytes };
    }
    if (this.deps.mediaTools === undefined) throw new Error("Studio Programme audio playback is unavailable.");
    if (readMode === "cache-only") return { kind: "deferred" };
    const bytes = await renderAudioProgramBufferLocally({
      program: audio,
      range: { start, end },
      tools: this.deps.mediaTools,
      signal,
    });
    return { kind: "wav", bytes };
  }
}
