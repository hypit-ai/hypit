import { createHash } from "node:crypto";
import {
  DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  type PictureFrameRequest,
  type PictureProgram,
} from "@hypit/picture-program";
import type { ProjectHost } from "@hypit/project";
import {
  exactTemporalFrameCount,
  exactTemporalRational,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import {
  isNlePicturePresent,
  isNlePictureSpace,
  isNlePictureStack,
  isNlePictureTrack,
  nleCompositionDuration,
  nleItemEnd,
  rootNleComposition,
  type NleComposition,
  type NlePictureLayer,
  type NlePicturePresentItem,
  type NleProject,
} from "../index.js";
import { evaluateNleCompositionLayoutAt } from "../session/stage1-layout.js";
import { studioFrameTime } from "../session/timeline-time.js";
import { prepareNleCompilation, type NleCompilationCache } from "./index.js";

const DEFAULT_COVER_MAX_DIMENSION = 640;
const OPENING_VISUAL_WINDOW_SECONDS = 10;

export type NleCoverCanvasExtent = {
  readonly width: number;
  readonly height: number;
};

export type NleCoverFramePlan = {
  readonly compositionId: string;
  readonly primaryFrame: number;
  readonly fallbackFrame?: number;
  readonly canvas: NleCoverCanvasExtent;
  readonly totalFrames: number;
};

export type PreparedNleCoverFrame = {
  readonly compositionId: string;
  readonly frame: number;
  readonly ordinal: number;
  readonly signature: string;
  readonly request: PictureFrameRequest;
};

type ActiveVisualSpan = {
  readonly id: string;
  readonly source: NlePicturePresentItem["source"];
  readonly startSec: number;
  readonly endSec: number;
  readonly durationSec: number;
  readonly entranceSec: number;
};

function exactSeconds(value: ExactTemporalValue): number {
  const r = exactTemporalRational(value);
  return Number(r.numerator) / Number(r.denominator);
}

function rateToFps(rate: TemporalRate): number {
  return rate.numerator / rate.denominator;
}

function clampFrame(frame: number, totalFrames: number): number {
  return Math.max(0, Math.min(totalFrames - 1, Math.floor(frame)));
}

function secondsToFrame(seconds: number, fps: number, totalFrames: number): number {
  return clampFrame(Math.floor(seconds * fps + 1e-9), totalFrames);
}

function evenDimension(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

/** Compute an even-aligned proportional cover canvas extent bounded by `maxDimension` on the longest side. */
export function nleCoverCanvasExtent(
  canvas: { readonly width: number; readonly height: number },
  maxDimension = DEFAULT_COVER_MAX_DIMENSION,
): NleCoverCanvasExtent {
  const width = Math.max(2, canvas.width);
  const height = Math.max(2, canvas.height);
  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width: evenDimension(width), height: evenDimension(height) };
  }
  const scale = maxDimension / longest;
  return {
    width: evenDimension(width * scale),
    height: evenDimension(height * scale),
  };
}

function itemEntranceSeconds(item: NlePicturePresentItem, durationSec: number): number {
  let maxEntrance = 0;
  for (const process of item.picture.processes ?? []) {
    if (!process.enabled) continue;
    const ct = process.controlTime;
    if (ct !== undefined && "edge" in ct && ct.edge === "start") {
      const sec = exactSeconds(ct.duration);
      if (Number.isFinite(sec) && sec > maxEntrance) maxEntrance = sec;
    }
  }
  return Math.min(maxEntrance, durationSec * 0.45);
}

function collectEnabledVisualSpans(layers: readonly NlePictureLayer[]): ActiveVisualSpan[] {
  const spans: ActiveVisualSpan[] = [];
  const visit = (list: readonly NlePictureLayer[]) => {
    for (const layer of list) {
      if (!layer.enabled) continue;
      if (isNlePictureStack(layer) || isNlePictureSpace(layer)) {
        visit(layer.tracks);
        continue;
      }
      if (!isNlePictureTrack(layer)) continue;
      for (const item of layer.items) {
        if (!item.enabled || !isNlePicturePresent(item)) continue;
        const startSec = exactSeconds(item.start);
        const endSec = exactSeconds(nleItemEnd(item));
        const durationSec = Math.max(0, endSec - startSec);
        if (!(durationSec > 0)) continue;
        spans.push({
          id: item.id,
          source: item.source,
          startSec,
          endSec,
          durationSec,
          entranceSec: itemEntranceSeconds(item, durationSec),
        });
      }
    }
  };
  visit(layers);
  spans.sort((a, b) => a.startSec - b.startSec || b.durationSec - a.durationSec);
  return spans;
}

/**
 * Deterministic, pure Stage-1 representative frame selector for an NLE project cover.
 * Focuses on the opening visual window so appending clips later keeps the cover stable,
 * skips leading empty gaps, opacity fade-ins, and start-edge entrance animations, and
 * prefers frames where layered visuals (e.g. media + title/component) are fully present.
 */
export function planNleCoverFrame(
  project: NleProject,
  options: { readonly maxDimension?: number } = {},
): NleCoverFramePlan | undefined {
  let composition: NleComposition;
  try {
    composition = rootNleComposition(project);
  } catch {
    return undefined;
  }
  const spans = collectEnabledVisualSpans(composition.picture.tracks);
  if (spans.length === 0) return undefined;

  const duration = nleCompositionDuration(project, composition);
  const totalFrames = exactTemporalFrameCount(duration, project.editRate);
  if (totalFrames <= 0) return undefined;

  const compDurSec = exactSeconds(duration);
  const fps = rateToFps(project.editRate);
  const firstStartSec = spans[0]!.startSec;
  const windowEndSec = Math.min(compDurSec, firstStartSec + OPENING_VISUAL_WINDOW_SECONDS);
  const openingSpans = spans.filter(span => span.startSec < windowEndSec && span.endSec > firstStartSec);
  const spanById = new Map(spans.map(span => [span.id, span]));

  const candidateFrames = new Set<number>();
  const addSec = (sec: number) => {
    if (!Number.isFinite(sec)) return;
    const clamped = Math.max(firstStartSec, Math.min(compDurSec - 1e-6, sec));
    candidateFrames.add(secondsToFrame(clamped, fps, totalFrames));
  };

  // 1. Per-item settled intro and midpoint samples for the earliest opening items.
  for (const span of openingSpans.slice(0, 4)) {
    const settleOffset = Math.min(
      span.durationSec * 0.5,
      Math.max(Math.min(1.0, span.durationSec * 0.25), span.entranceSec + 0.1),
    );
    addSec(span.startSec + settleOffset);
    addSec(span.startSec + span.durationSec * 0.5);
  }

  // 2. Sweep-line overlap intervals inside the opening visual window to catch backdrop + title peaks.
  const boundaries = new Set<number>([firstStartSec, windowEndSec]);
  for (const span of openingSpans) {
    boundaries.add(Math.max(firstStartSec, Math.min(windowEndSec, span.startSec)));
    boundaries.add(Math.max(firstStartSec, Math.min(windowEndSec, span.endSec)));
    if (span.entranceSec > 0) {
      boundaries.add(Math.max(firstStartSec, Math.min(windowEndSec, span.startSec + span.entranceSec + 0.05)));
    }
  }
  const sortedBounds = [...boundaries].sort((a, b) => a - b);
  const intervals: Array<{ readonly start: number; readonly end: number; readonly count: number }> = [];
  for (let i = 0; i + 1 < sortedBounds.length; i += 1) {
    const start = sortedBounds[i]!;
    const end = sortedBounds[i + 1]!;
    if (end - start <= 1e-4) continue;
    const probe = (start + end) * 0.5;
    let count = 0;
    for (const span of openingSpans) {
      if (span.startSec <= probe && probe < span.endSec) count += 1;
    }
    if (count > 0) intervals.push({ start, end, count });
  }
  intervals.sort((a, b) => b.count - a.count || a.start - b.start);
  for (const interval of intervals.slice(0, 3)) {
    const len = interval.end - interval.start;
    addSec(interval.start + Math.min(len * 0.5, 1.0));
  }

  const scored: Array<{ readonly frame: number; readonly sec: number; readonly score: number }> = [];
  for (const frame of candidateFrames) {
    const time = studioFrameTime(frame, project.editRate);
    const sec = exactSeconds(time);
    const evaluated = evaluateNleCompositionLayoutAt(composition, time, duration);
    let strongCount = 0;
    let anyVisibleCount = 0;
    let totalCoverage = 0;
    let maxCoverage = 0;
    let hasMedia = false;
    let hasComponentOrComp = false;

    for (const layout of evaluated.byItemId.values()) {
      if (!layout.visible || layout.backfaceCulled) continue;
      if (layout.effectiveOpacity > 0.05) anyVisibleCount += 1;
      if (layout.effectiveOpacity < 0.75) continue;
      strongCount += 1;
      totalCoverage += layout.coverage;
      if (layout.coverage > maxCoverage) maxCoverage = layout.coverage;
      const span = spanById.get(layout.itemId);
      if (span?.source === "media") hasMedia = true;
      else if (span !== undefined) hasComponentOrComp = true;
    }

    const cappedCoverage = Math.min(1.2, totalCoverage);
    const timePenalty = Math.max(0, sec - firstStartSec) * 0.03;
    const score = (strongCount > 0 ? 10 : anyVisibleCount > 0 ? 2 : 0)
      + (maxCoverage >= 0.5 ? 4 : 0)
      + cappedCoverage * 3
      + Math.min(3, strongCount) * 1.5
      + (hasMedia && hasComponentOrComp ? 2.5 : 0)
      - timePenalty;

    scored.push({ frame, sec, score });
  }

  if (scored.length === 0) return undefined;
  scored.sort((a, b) => b.score - a.score || a.frame - b.frame);

  const primary = scored[0]!;
  const minSeparationFrames = Math.max(10, Math.round(fps * 0.5));
  let fallbackFrame: number | undefined;
  for (const entry of scored.slice(1)) {
    if (Math.abs(entry.frame - primary.frame) >= minSeparationFrames && entry.score > 2) {
      fallbackFrame = entry.frame;
      break;
    }
  }
  if (fallbackFrame === undefined) {
    const longestOpening = [...openingSpans].sort((a, b) => b.durationSec - a.durationSec)[0];
    if (longestOpening !== undefined) {
      const midFrame = secondsToFrame(longestOpening.startSec + longestOpening.durationSec * 0.5, fps, totalFrames);
      if (midFrame !== primary.frame) fallbackFrame = midFrame;
    }
  }

  return {
    compositionId: composition.id,
    primaryFrame: primary.frame,
    ...(fallbackFrame === undefined ? {} : { fallbackFrame }),
    canvas: nleCoverCanvasExtent(composition.picture.canvas, options.maxDimension),
    totalFrames,
  };
}

function programFingerprint(
  host: ProjectHost,
  compositionId: string,
  frame: number,
  ordinal: number,
  program: PictureProgram,
): string {
  const resources = [...new Set([
    ...program.artifacts.filter(artifact => artifact.usage.kind !== "never").map(artifact => artifact.resource.address),
    ...program.videoSources.filter(source => source.usage.kind !== "never").map(source => source.resource.address),
  ])];
  const versions = resources.map(address => {
    const version = host.files.resourceVersion(address);
    if (version === undefined) throw new Error(`Cover resource is unavailable: ${address}.`);
    return version;
  });
  return createHash("sha256")
    .update(JSON.stringify(["nle-cover-1", compositionId, frame, ordinal, program, versions]))
    .digest("hex");
}

/** Compile a single NLE cover frame and compute its content-addressed dependency signature. */
export async function prepareNleCoverFrame(input: {
  readonly host: ProjectHost;
  readonly document: string;
  readonly snapshot: NleProject;
  readonly plan: NleCoverFramePlan;
  readonly frame: number;
  readonly cache?: NleCompilationCache;
  readonly signal?: AbortSignal;
}): Promise<PreparedNleCoverFrame> {
  const { host, document, snapshot, plan, frame, cache, signal } = input;
  const compilation = await prepareNleCompilation({
    host,
    document,
    snapshot,
    composition: plan.compositionId,
    pictureOnly: true,
    ...(cache === undefined ? {} : { cache }),
    ...(signal === undefined ? {} : { signal }),
  });
  signal?.throwIfAborted();
  const editRate = snapshot.editRate;
  const compiledFrames = compilation.expandTemporalFrames(editRate, [frame]);
  const ordinal = compiledFrames.indexOf(frame);
  if (ordinal < 0) {
    throw new Error(`Compiled cover programme is missing frame ${frame}.`);
  }
  const program = compilation.compilePicture({
    frameRate: editRate,
    canvas: {
      width: plan.canvas.width,
      height: plan.canvas.height,
      background: DEFAULT_PICTURE_OUTPUT_BACKGROUND,
    },
    quality: "draft",
    frames: compiledFrames,
  });
  const signature = programFingerprint(host, plan.compositionId, frame, ordinal, program);
  return {
    compositionId: plan.compositionId,
    frame,
    ordinal,
    signature,
    request: {
      program,
      picture: { alpha: "opaque" },
      frames: [ordinal],
    },
  };
}
