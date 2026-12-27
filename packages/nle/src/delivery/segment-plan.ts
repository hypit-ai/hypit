import { createHash } from "node:crypto";
import {
  canvasSequentialPrerollFrames,
  isPictureCanvasVisual,
  shaderNodeTemporalSupport,
  shaderUsesTimeUniforms,
  temporalOperatorFrameRadius,
  totalTemporalBackFrames,
  type PictureCanvas,
  type PictureRasterRequest,
  type TemporalSupportSpec,
} from "@hypit/picture-program";
import { computeH264TargetBitrate } from "@hypit/picture-program/video";
import {
  addExactTemporalValues,
  addRational,
  ceilRational,
  compareRational,
  exactTemporalFrameCount,
  exactTemporalFrameIndex,
  exactTemporalRational,
  multiplyRational,
  parseExactRationalWire,
  rational,
  subtractRational,
  type ExactRationalWire,
  type ExactTemporalValue,
  type Rational,
  type TemporalMap,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { occurrenceParentRange } from "./compiler/occurrence.js";
import type { CompilationGraph, PictureNode, PictureNodeId, PictureOccurrence } from "./compiler/types.js";

const SEGMENT_SIGNATURE_VERSION = 1;

export type NleRenderSegmentKind = "still" | "light" | "heavy";

export type NleRenderSegmentDescriptor = {
  readonly index: number;
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly frameCount: number;
  /** Content-addressed SHA-256 signature computed purely from relative Lowered IR + resource fingerprints. */
  readonly signature: string;
  readonly kind: NleRenderSegmentKind;
  /** Shared span identity across consecutive sub-segments of a long natural span. */
  readonly spanKey: string;
  /** True when the segment contains any sequential (history-dependent) JS/3D component. */
  readonly hasSequential: boolean;
};

export type NleRenderSegmentPlan = {
  readonly composition: string;
  readonly frameRate: TemporalRate;
  readonly canvas: { readonly width: number; readonly height: number; readonly background: string };
  readonly quality: PictureRasterRequest["quality"];
  readonly codec: "h264";
  readonly bitrate: number;
  readonly colorSpace: "srgb" | "linear-srgb";
  readonly displayTransform: "standard" | "filmic" | "agx";
  readonly totalFrames: number;
  readonly segments: readonly NleRenderSegmentDescriptor[];
};

export type PlanNleRenderSegmentsOptions = {
  readonly composition: string;
  readonly frameRate: TemporalRate;
  readonly canvas: PictureCanvas;
  readonly quality: PictureRasterRequest["quality"];
  /** Target video codec (defaults to "h264"). */
  readonly codec?: "h264";
  /** Target video bitrate in bits/sec (defaults to `computeH264TargetBitrate`). */
  readonly bitrate?: number;
  /** Host-owned resource version resolver (e.g. `ProjectHost.files.resourceVersion`). */
  readonly resourceVersion: (address: string) => string | undefined;
};

function frameRational(frame: number, rate: TemporalRate): Rational {
  return {
    numerator: BigInt(frame) * BigInt(rate.denominator),
    denominator: BigInt(rate.numerator),
  };
}

function expandTemporalWindow(
  activeStart: Rational | undefined,
  activeEnd: Rational | undefined,
  endSlackFrames: number,
  radius: TemporalSupportSpec,
  rate: TemporalRate,
): { readonly start: Rational | undefined; readonly end: Rational | undefined; readonly endSlack: number } {
  let childStart = activeStart;
  let childEnd = activeEnd;
  let childEndSlack = endSlackFrames;
  if (activeStart !== undefined && activeEnd !== undefined) {
    const totalBack = totalTemporalBackFrames(radius);
    if (totalBack > 0) {
      const backDuration: Rational = {
        numerator: BigInt(Math.ceil(totalBack * 1_000_000)) * BigInt(rate.denominator),
        denominator: 1_000_000n * BigInt(rate.numerator),
      };
      childStart = subtractRational(activeStart, backDuration);
    }
    if (radius.fwd > 0) {
      // `activeEnd` is an exclusive upper bound sitting `endSlackFrames` frames past the
      // latest evaluated sample (1 frame at segment level because the last integer frame
      // is `endFrameExclusive - 1`). For physical `shutter` semantics (`strictFwd`), midpoint
      // offsets stay strictly `< radius.fwd`; inclusive temporal taps reach `radius.fwd`.
      const strict = radius.strictFwd === true;
      if (strict ? radius.fwd <= endSlackFrames : radius.fwd < endSlackFrames) {
        childEndSlack = Math.max(0, endSlackFrames - radius.fwd);
      } else {
        const excess = Math.max(radius.fwd - endSlackFrames, strict ? 0 : 1e-6);
        const fwdDuration: Rational = {
          numerator: BigInt(Math.ceil(excess * 1_000_000)) * BigInt(rate.denominator),
          denominator: 1_000_000n * BigInt(rate.numerator),
        };
        childEnd = addRational(activeEnd, fwdDuration);
        childEndSlack = 0;
      }
    }
  }
  return { start: childStart, end: childEnd, endSlack: childEndSlack };
}

function rationalKey(r: Rational): string {
  return `${r.numerator.toString()}/${r.denominator.toString()}`;
}

function relRationalKey(value: ExactTemporalValue, origin: Rational): string {
  return rationalKey(subtractRational(exactTemporalRational(value), origin));
}

function rangesOverlap(aStart: Rational, aEnd: Rational, bStart: Rational, bEnd: Rational): boolean {
  return compareRational(aStart, bEnd) < 0 && compareRational(bStart, aEnd) < 0;
}

function maxRational(a: Rational, b: Rational): Rational {
  return compareRational(a, b) >= 0 ? a : b;
}

function minRational(a: Rational, b: Rational): Rational {
  return compareRational(a, b) <= 0 ? a : b;
}

function digestNormalized(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

/** Canonical half-open T1 -> T2 frame boundary (`ceil(time * N / D)`), matching `compilePicture`'s `firstFrameAt`. */
function firstFrameAtRational(r: Rational, rate: TemporalRate): number {
  if (rate.denominator <= 0) return 0;
  return exactTemporalFrameIndex(r, rate, "ceil");
}

function collectBoundaryFrames(
  graph: CompilationGraph,
  rate: TemporalRate,
  totalFrames: number,
): readonly number[] {
  const boundaries = new Set<number>([0, totalFrames]);
  const addTime = (value: ExactTemporalValue) => {
    const frame = Math.max(0, Math.min(totalFrames, firstFrameAtRational(exactTemporalRational(value), rate)));
    boundaries.add(frame);
  };
  const picture = graph.picture;
  if (picture !== undefined) {
    const visited = new Set<string>();
    const visit = (nodeId: PictureNodeId) => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      const node = picture.nodes[nodeId];
      if (node === undefined) return;
      switch (node.kind) {
        case "use": {
          const occ = picture.occurrences[node.occurrence];
          if (occ !== undefined) {
            const parentRange = occurrenceParentRange(occ);
            addTime(parentRange.start);
            addTime(parentRange.end);
          }
          break;
        }
        case "restrict":
          addTime(node.range.start);
          addTime(node.range.end);
          visit(node.input);
          break;
        case "composition": {
          addTime(node.start);
          const stage0 = node.mapping.stages[0];
          if (stage0 !== undefined) {
            addTime(addExactTemporalValues(node.start, stage0.target.duration));
          }
          break;
        }
        case "over":
          for (const child of node.inputs) visit(child);
          break;
        case "crop":
        case "remap":
        case "composite":
        case "blur":
        case "border":
        case "shadow":
        case "rgb-transfer":
        case "color-space-convert":
        case "spatial":
        case "temporal":
          visit(node.input);
          break;
        case "dissolve":
          visit(node.outgoing);
          visit(node.incoming);
          break;
        case "alpha-mix":
          if (node.ranges !== undefined) {
            for (const range of node.ranges) {
              addTime(range.start);
              addTime(range.end);
            }
          }
          if (node.input !== undefined) visit(node.input);
          visit(node.effect);
          visit(node.matte);
          break;
        case "shader":
        case "canvas":
          if (node.sourceOccurrence !== undefined) {
            const occ = picture.occurrences[node.sourceOccurrence];
            if (occ !== undefined) {
              const parentRange = occurrenceParentRange(occ);
              addTime(parentRange.start);
              addTime(parentRange.end);
            }
          }
          for (const child of Object.values(node.inputs)) visit(child);
          break;
        case "space-3d":
          for (const child of Object.values(node.inputs)) visit(child);
          break;
        case "transparent":
        case "path-mask":
          break;
        default: {
          const _exhaustive: never = node;
          void _exhaustive;
          break;
        }
      }
    };
    visit(picture.root);
  }
  return [...boundaries].sort((a, b) => a - b);
}

type RawSegmentSpan = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly spanKey: string;
};

/**
 * Partition cut boundaries into natural spans:
 * - Coalesce micro-spans shorter than ~1s into adjacent spans (capped at 4s).
 * - Do NOT subdivide long spans yet: only `heavy` spans are subdivided after classification,
 *   so a 1-hour plain `light` video (or long `still`) remains a single unfragmented span.
 */
function buildNaturalSpans(boundaries: readonly number[], rate: TemporalRate): readonly { readonly start: number; readonly end: number }[] {
  const fps = Math.max(1, rate.numerator / rate.denominator);
  const minFrames = Math.max(1, Math.round(fps)); // ~1s
  const maxCoalesceFrames = Math.max(minFrames, Math.round(4 * fps)); // ~4s

  const natural: { start: number; end: number }[] = [];
  for (let i = 0; i + 1 < boundaries.length; i += 1) {
    const start = boundaries[i]!;
    const end = boundaries[i + 1]!;
    if (end <= start) continue;
    natural.push({ start, end });
  }
  if (natural.length === 0) return [];

  const coalesced: { start: number; end: number }[] = [];
  for (const span of natural) {
    const prev = coalesced.at(-1);
    const len = span.end - span.start;
    if (prev !== undefined && (len < minFrames || prev.end - prev.start < minFrames) && (span.end - prev.start) <= maxCoalesceFrames) {
      prev.end = span.end;
    } else {
      coalesced.push({ ...span });
    }
  }
  return coalesced;
}

/** Subdivide a long `heavy` span from its own origin so upstream ripple edits preserve 100% of downstream signatures. */
function subdivideHeavySpan(
  span: { readonly start: number; readonly end: number },
  spanKey: string,
  rate: TemporalRate,
): readonly RawSegmentSpan[] {
  const fps = Math.max(1, rate.numerator / rate.denominator);
  const minFrames = Math.max(1, Math.round(fps));
  const maxFrames = Math.max(minFrames, Math.round(4 * fps)); // ~4s
  const result: RawSegmentSpan[] = [];
  let cursor = span.start;
  while (cursor < span.end) {
    const next = Math.min(span.end, cursor + maxFrames);
    const remaining = span.end - next;
    const end = remaining > 0 && remaining < Math.floor(minFrames / 2) ? span.end : next;
    result.push({ startFrame: cursor, endFrameExclusive: end, spanKey });
    cursor = end;
  }
  return result;
}

function normalizeRangeRelative(range: TemporalRange, origin: Rational): unknown {
  return {
    start: relRationalKey(range.start, origin),
    end: relRationalKey(range.end, origin),
  };
}

function normalizeTemporalWrap(wrap: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue }): unknown {
  return {
    start: rationalKey(exactTemporalRational(wrap.start)),
    end: rationalKey(exactTemporalRational(wrap.end)),
  };
}

function normalizeTemporalPiece(piece: TemporalMap["stages"][number]["pieces"][number]): unknown {
  if ("rate" in piece) {
    return {
      kind: "affine",
      start: rationalKey(exactTemporalRational(piece.target.start)),
      end: rationalKey(exactTemporalRational(piece.target.end)),
      sourceAtStart: rationalKey(exactTemporalRational(piece.sourceAtStart)),
      rate: rationalKey(rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator))),
      ...(piece.wrap === undefined ? {} : { wrap: normalizeTemporalWrap(piece.wrap) }),
      ...(piece.holdSide === undefined ? {} : { holdSide: piece.holdSide }),
    };
  }
  return {
    kind: "cubic",
    start: rationalKey(exactTemporalRational(piece.target.start)),
    end: rationalKey(exactTemporalRational(piece.target.end)),
    sourceAtStart: rationalKey(exactTemporalRational(piece.sourceAtStart)),
    sourceControl1: rationalKey(exactTemporalRational(piece.sourceControl1)),
    sourceControl2: rationalKey(exactTemporalRational(piece.sourceControl2)),
    sourceAtEnd: rationalKey(exactTemporalRational(piece.sourceAtEnd)),
  };
}

function normalizeTemporalMap(map: TemporalMap): unknown {
  return map.stages.map(stage => ({
    duration: rationalKey(exactTemporalRational(stage.target.duration)),
    pieces: stage.pieces.map(normalizeTemporalPiece),
    ...(stage.posterize === undefined
      ? {}
      : { posterize: rationalKey(rational(BigInt(stage.posterize.numerator), BigInt(stage.posterize.denominator))) }),
  }));
}

/**
 * Window-localized normalization for parent-time control mappings.
 * Stage 0's `target` is the parent Composition domain (whose `.duration` equals the whole timeline
 * duration); hashing `.duration` or unclipped out-of-window pieces would falsely invalidate every
 * earlier segment whenever content is added/trimmed at the end of the timeline or rippled upstream.
 */
function normalizeControlTemporalMap(
  map: TemporalMap,
  origin: Rational | undefined,
  activeStart: Rational | undefined,
  activeEnd: Rational | undefined,
): unknown {
  return map.stages.map((stage, stageIndex) => {
    let posterize: Record<string, unknown> = {};
    if (stage.posterize !== undefined) {
      let phase: string | undefined;
      if (stageIndex === 0 && origin !== undefined) {
        const pRate = rational(BigInt(stage.posterize.numerator), BigInt(stage.posterize.denominator));
        const prod = multiplyRational(origin, pRate);
        const rem = ((prod.numerator % prod.denominator) + prod.denominator) % prod.denominator;
        phase = rationalKey(rational(rem, prod.denominator));
      }
      posterize = {
        posterize: rationalKey(rational(BigInt(stage.posterize.numerator), BigInt(stage.posterize.denominator))),
        ...(phase === undefined ? {} : { posterizePhase: phase }),
      };
    }
    if (stageIndex === 0 && origin !== undefined && activeStart !== undefined && activeEnd !== undefined) {
      const pieces = stage.pieces.flatMap((piece): unknown[] => {
        const pStart = exactTemporalRational(piece.target.start);
        const pEnd = exactTemporalRational(piece.target.end);
        if (!rangesOverlap(pStart, pEnd, activeStart, activeEnd)) return [];
        if ("rate" in piece) {
          const cStart = maxRational(activeStart, pStart);
          const cEnd = minRational(activeEnd, pEnd);
          const dt = subtractRational(cStart, pStart);
          const rateRat = rational(BigInt(piece.rate.numerator), BigInt(piece.rate.denominator));
          const sourceAtStart = addRational(
            exactTemporalRational(piece.sourceAtStart),
            multiplyRational(dt, rateRat),
          );
          return [{
            kind: "affine",
            start: rationalKey(subtractRational(cStart, origin)),
            end: rationalKey(subtractRational(cEnd, origin)),
            sourceAtStart: rationalKey(sourceAtStart),
            rate: rationalKey(rateRat),
            ...(piece.wrap === undefined ? {} : { wrap: normalizeTemporalWrap(piece.wrap) }),
            ...(piece.holdSide === undefined ? {} : { holdSide: piece.holdSide }),
          }];
        }
        return [{
          kind: "cubic",
          target: normalizeRangeRelative(piece.target, origin),
          sourceAtStart: rationalKey(exactTemporalRational(piece.sourceAtStart)),
          sourceControl1: rationalKey(exactTemporalRational(piece.sourceControl1)),
          sourceControl2: rationalKey(exactTemporalRational(piece.sourceControl2)),
          sourceAtEnd: rationalKey(exactTemporalRational(piece.sourceAtEnd)),
        }];
      });
      return { pieces, ...posterize };
    }
    return { pieces: stage.pieces.map(normalizeTemporalPiece), ...posterize };
  });
}

function normalizeControlMappings(
  mappings: Readonly<Record<string, TemporalMap>> | undefined,
  origin: Rational | undefined,
  activeStart: Rational | undefined,
  activeEnd: Rational | undefined,
): unknown {
  if (mappings === undefined) return undefined;
  const keys = Object.keys(mappings).sort();
  if (keys.length === 0) return undefined;
  return keys.map(k => [k, normalizeControlTemporalMap(mappings[k]!, origin, activeStart, activeEnd)]);
}

/**
 * Window-localized normalization for 3D space (`nle-space-3d`) and 3D-to-2D projection (`project3d`)
 * evaluator payloads. Strips whole-composition `compDuration` (retaining exact closed-endpoint
 * semantics only for shots/surfaces/rigs whose end touches `compDuration` inside this segment
 * window) and filters out-of-window shots/surfaces/rigs so appending or editing content elsewhere
 * on the timeline preserves 100% of unaffected segment signatures.
 */
function isExactRationalWireValue(value: unknown): value is ExactRationalWire {
  return Array.isArray(value)
    && value.length === 2
    && typeof value[0] === "string"
    && typeof value[1] === "string"
    && /^(?:0|-?[1-9][0-9]*)$/u.test(value[0])
    && /^[1-9][0-9]*$/u.test(value[1]);
}

function normalize3dDomainData(
  data: unknown,
  activeStart: Rational | undefined,
  activeEnd: Rational | undefined,
  activeSurfaceIndices?: ReadonlySet<number>,
): unknown {
  if (data === null || typeof data !== "object" || activeStart === undefined || activeEnd === undefined) {
    return data;
  }
  const rec = data as Record<string, unknown>;
  if (!isExactRationalWireValue(rec.compDuration)) return data;
  const ZERO_RAT = rational(0n);
  const compDur = parseExactRationalWire(rec.compDuration);

  const overlapsWindow = (start: Rational, end: Rational): boolean =>
    compareRational(start, activeEnd) < 0
    && (compareRational(end, activeStart) > 0
      || (compareRational(end, compDur) >= 0 && compareRational(activeStart, end) <= 0));

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rec)) {
    if (key === "compDuration") continue;
    if (key === "cameraShots" && Array.isArray(value)) {
      out[key] = value.flatMap((raw) => {
        if (raw === null || typeof raw !== "object") return [raw];
        const sh = raw as Record<string, unknown>;
        const start = isExactRationalWireValue(sh.start) ? parseExactRationalWire(sh.start) : ZERO_RAT;
        const end = isExactRationalWireValue(sh.end) ? parseExactRationalWire(sh.end) : compDur;
        if (!overlapsWindow(start, end)) return [];
        const atCompEnd = compareRational(end, compDur) >= 0 && compareRational(activeEnd, end) > 0;
        return [atCompEnd ? { ...sh, atCompEnd: true } : sh];
      });
      continue;
    }
    if (key === "surfaces" && Array.isArray(value)) {
      out[key] = value.flatMap((raw, idx) => {
        if (activeSurfaceIndices !== undefined && !activeSurfaceIndices.has(idx)) return [];
        if (raw === null || typeof raw !== "object") return [raw];
        const s = raw as Record<string, unknown>;
        const start = isExactRationalWireValue(s.start) ? parseExactRationalWire(s.start) : ZERO_RAT;
        const end = isExactRationalWireValue(s.end) ? parseExactRationalWire(s.end) : compDur;
        if (!overlapsWindow(start, end)) return [];
        const atCompEnd = compareRational(end, compDur) >= 0 && compareRational(activeEnd, end) > 0;
        return [atCompEnd ? { ...s, atCompEnd: true } : s];
      });
      continue;
    }
    if (key === "rigs" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const normalizedRigs: Record<string, unknown> = {};
      for (const [rigId, items] of Object.entries(value as Record<string, unknown>)) {
        if (!Array.isArray(items)) {
          normalizedRigs[rigId] = items;
          continue;
        }
        normalizedRigs[rigId] = items.flatMap((raw) => {
          if (raw === null || typeof raw !== "object") return [raw];
          const it = raw as Record<string, unknown>;
          const start = isExactRationalWireValue(it.start) ? parseExactRationalWire(it.start) : ZERO_RAT;
          const end = isExactRationalWireValue(it.end) ? parseExactRationalWire(it.end) : compDur;
          if (!overlapsWindow(start, end)) return [];
          const atCompEnd = isExactRationalWireValue(it.end) && compareRational(end, compDur) >= 0 && compareRational(activeEnd, end) > 0;
          return [atCompEnd ? { ...it, atCompEnd: true } : it];
        });
      }
      out[key] = normalizedRigs;
      continue;
    }
    if (key === "animatedParams" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      out[key] = normalizeAnimatedParams(value as Readonly<Record<string, unknown>>, activeStart, activeEnd);
      continue;
    }
    out[key] = value;
  }
  return out;
}

function normalizeAnimatedParams(
  animatedParams: Readonly<Record<string, unknown>> | undefined,
  activeStart: Rational | undefined,
  activeEnd: Rational | undefined,
): unknown {
  if (animatedParams === undefined || activeStart === undefined || activeEnd === undefined) {
    return animatedParams;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, track] of Object.entries(animatedParams)) {
    if (track !== null && typeof track === "object" && "project3d" in track) {
      const rec = track as Record<string, unknown>;
      const nextProj = normalize3dDomainData(rec.project3d, activeStart, activeEnd);
      if (nextProj !== rec.project3d) {
        changed = true;
        out[key] = { ...rec, project3d: nextProj };
        continue;
      }
    }
    out[key] = track;
  }
  return changed ? out : animatedParams;
}

function normalizeSpecAnimatedParams<T extends { readonly animatedParams?: Readonly<Record<string, unknown>> }>(
  spec: T,
  activeStart: Rational | undefined,
  activeEnd: Rational | undefined,
): T {
  if (spec.animatedParams === undefined || activeStart === undefined || activeEnd === undefined) return spec;
  const next = normalizeAnimatedParams(spec.animatedParams, activeStart, activeEnd);
  return next === spec.animatedParams ? spec : { ...spec, animatedParams: next as T["animatedParams"] };
}

function normalizeSegmentFromGraph(
  graph: CompilationGraph,
  startFrame: number,
  endFrameExclusive: number,
  rate: TemporalRate,
  canvas: PictureCanvas,
  quality: PictureRasterRequest["quality"],
  codec: "h264",
  bitrate: number,
  fingerprint: (address: string) => string,
): { readonly signature: string; readonly kind: NleRenderSegmentKind; readonly hasSequential: boolean } {
  const frameCount = endFrameExclusive - startFrame;
  const segStart = frameRational(startFrame, rate);
  const segEnd = frameRational(endFrameExclusive, rate);
  const resourceFingerprints = new Map<string, string>();
  const trackResource = (address: string): string => {
    let fp = resourceFingerprints.get(address);
    if (fp === undefined) {
      fp = fingerprint(address);
      resourceFingerprints.set(address, fp);
    }
    return fp;
  };

  const videoOccurrences = new Set<string>();
  const nodeMemo = new Map<string, { readonly digest: string | null; readonly animated: boolean; readonly sequential: boolean }>();
  let hasDynamicVisual = false;
  let hasAnimatedNode = false;
  let hasHeavyDynamic = false;
  let hasSequential = false;

  const normalizeOccurrence = (graphId: string, occurrenceId: string, occ: PictureOccurrence, origin: Rational | undefined): unknown => {
    const relStart = origin === undefined
      ? rationalKey(exactTemporalRational(occ.placement.start))
      : relRationalKey(occ.placement.start, origin);
    const localActive = {
      start: rationalKey(exactTemporalRational(occ.placement.active.start)),
      end: rationalKey(exactTemporalRational(occ.placement.active.end)),
    };

    if (occ.content.kind === "media") {
      const media = occ.content.media;
      const isSignal = occ.picture?.kind === "signal";
      if (isSignal) {
        videoOccurrences.add(`${graphId}\0${occurrenceId}`);
        if (occ.picture.reconstruction?.kind === "optical-flow") {
          hasHeavyDynamic = true;
        }
      }
      const fp = trackResource(media.resource.address);
      return {
        kind: "media",
        relStart,
        active: localActive,
        address: media.resource.address,
        mediaType: media.resource.mediaType,
        fingerprint: fp,
        interpretation: media.interpretation.picture?.interpretation,
        ...(media.interpretation.picture?.kind === "signal"
          ? { streamIndex: media.interpretation.picture.streamIndex }
          : {}),
        picture: occ.picture === undefined ? undefined : (
          occ.picture.kind === "constant"
            ? { kind: "constant", spatialDomain: occ.picture.spatialDomain }
            : {
                kind: "signal",
                spatialDomain: occ.picture.spatialDomain,
                mapping: normalizeTemporalMap(occ.picture.mapping),
                reconstruction: occ.picture.reconstruction,
              }
        ),
      };
    }

    // Visual source: Canvas2D / WebGL / Three.js / Lottie / Shader
    const visual = occ.content.visual;
    const deps = (visual.dependencies ?? []).map(dep => ({
      id: dep.id,
      kind: dep.kind,
      mediaType: dep.resource.mediaType,
      address: dep.resource.address,
      fingerprint: trackResource(dep.resource.address),
    }));

    if (isPictureCanvasVisual(visual)) {
      if (visual.temporal?.mode !== "static") hasDynamicVisual = true;
      if (visual.temporal?.mode === "sequential") hasSequential = true;
      if (visual.prepare !== undefined || visual.temporal?.mode === "sequential") hasHeavyDynamic = true;
      return {
        kind: "canvas-visual",
        relStart,
        active: localActive,
        setup: visual.setup,
        prepare: visual.prepare,
        data: visual.data,
        outset: visual.outset,
        temporal: visual.temporal,
        deps,
        picture: occ.picture?.kind === "signal"
          ? { kind: "signal", mapping: normalizeTemporalMap(occ.picture.mapping) }
          : { kind: "constant" },
      };
    }

    const shader = visual.shader;
    if (shader.feedback !== undefined) {
      hasDynamicVisual = true;
      hasSequential = true;
      hasHeavyDynamic = true;
    } else if (shader.evaluate !== undefined
      || (shader.uniformBindings !== undefined && Object.keys(shader.uniformBindings).length > 0)
      || (shader.animatedParams !== undefined && Object.keys(shader.animatedParams).length > 0)
      || shaderUsesTimeUniforms(shader.passes)) {
      hasDynamicVisual = true;
    }
    if (shader.passes.length >= 3 || (shader.aovInputs !== undefined && Object.keys(shader.aovInputs).length > 0)) {
      hasHeavyDynamic = true;
    }
    return {
      kind: "shader-visual",
      relStart,
      active: localActive,
      shader,
      deps,
      picture: occ.picture?.kind === "signal"
        ? { kind: "signal", mapping: normalizeTemporalMap(occ.picture.mapping) }
        : { kind: "constant" },
    };
  };

  const normalizeNode = (
    currentGraph: CompilationGraph,
    nodeId: PictureNodeId,
    origin: Rational | undefined,
    activeStart: Rational | undefined,
    activeEnd: Rational | undefined,
    endSlackFrames = 0,
  ): string | null => {
    const picture = currentGraph.picture;
    if (picture === undefined) return null;
    const node: PictureNode | undefined = picture.nodes[nodeId];
    if (node === undefined) return null;

    const memoKey = `${currentGraph.id}\0${nodeId}\0${origin === undefined ? "" : rationalKey(origin)}\0${activeStart === undefined ? "" : rationalKey(activeStart)}\0${activeEnd === undefined ? "" : rationalKey(activeEnd)}\0${endSlackFrames}`;
    const cached = nodeMemo.get(memoKey);
    if (cached !== undefined) {
      if (cached.animated) hasAnimatedNode = true;
      if (cached.sequential) hasSequential = true;
      return cached.digest;
    }

    const outerAnimated = hasAnimatedNode;
    const outerSequential = hasSequential;
    hasAnimatedNode = false;
    hasSequential = false;
    let result: string | null;

    switch (node.kind) {
      case "transparent":
        result = null;
        break;
      case "use": {
        const occ = picture.occurrences[node.occurrence];
        if (occ === undefined) { result = null; break; }
        if (activeStart !== undefined && activeEnd !== undefined) {
          const parentRange = occurrenceParentRange(occ);
          const oStart = exactTemporalRational(parentRange.start);
          const oEnd = exactTemporalRational(parentRange.end);
          if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) { result = null; break; }
        }
        if (node.animatedParams !== undefined) hasAnimatedNode = true;
        result = digestNormalized({
          kind: "use",
          occurrence: normalizeOccurrence(currentGraph.id, node.occurrence, occ, origin),
          ...(node.animatedParams === undefined ? {} : { animatedParams: normalizeAnimatedParams(node.animatedParams, activeStart, activeEnd) }),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
        });
        break;
      }
      case "restrict": {
        const rStart = exactTemporalRational(node.range.start);
        const rEnd = exactTemporalRational(node.range.end);
        let childStart: Rational = rStart;
        let childEnd: Rational = rEnd;
        let childEndSlack = 0;
        if (activeStart !== undefined && activeEnd !== undefined) {
          if (!rangesOverlap(rStart, rEnd, activeStart, activeEnd)) { result = null; break; }
          childStart = maxRational(activeStart, rStart);
          if (compareRational(rEnd, activeEnd) >= 0) {
            childEnd = activeEnd;
            childEndSlack = endSlackFrames;
          } else {
            childEnd = rEnd;
          }
        }
        const child = normalizeNode(currentGraph, node.input, origin, childStart, childEnd, childEndSlack);
        if (child === null) { result = null; break; }
        // A restrict node whose range completely covers [activeStart, activeEnd] is an identity
        // operation on stateless subgraphs; never elide when the child contains sequential/feedback
        // state whose clip-origin preroll depends on `rStart`.
        if (!hasSequential
          && activeStart !== undefined && activeEnd !== undefined
          && compareRational(rStart, activeStart) <= 0
          && compareRational(rEnd, activeEnd) >= 0) {
          result = child;
          break;
        }
        const hashedRange = origin === undefined
          ? node.range
          : hasSequential
            ? {
                start: rationalKey(subtractRational(rStart, origin)),
                end: activeEnd !== undefined ? rationalKey(subtractRational(childEnd, origin)) : rationalKey(subtractRational(rEnd, origin)),
              }
            : activeStart !== undefined && activeEnd !== undefined
              ? {
                  start: rationalKey(subtractRational(childStart, origin)),
                  end: rationalKey(subtractRational(childEnd, origin)),
                }
              : normalizeRangeRelative(node.range, origin);
        result = digestNormalized({
          kind: "restrict",
          range: hashedRange,
          input: child,
        });
        break;
      }
      case "over": {
        const children = node.inputs
          .map(id => normalizeNode(currentGraph, id, origin, activeStart, activeEnd, endSlackFrames))
          .filter((value): value is string => value !== null);
        if (children.length === 0) { result = null; break; }
        result = children.length === 1 && !node.isolate
          ? children[0]!
          : digestNormalized({ kind: "over", ...(node.isolate ? { isolate: true } : {}), inputs: children });
        break;
      }
      case "crop": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        result = child === null ? null : digestNormalized({ kind: "crop", region: node.region, input: child });
        break;
      }
      case "remap": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        result = child === null ? null : digestNormalized({ kind: "remap", mapping: node.mapping, input: child });
        break;
      }
      case "composite": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        result = child === null ? null : digestNormalized({ kind: "composite", opacity: node.opacity, blendMode: node.blendMode, input: child });
        break;
      }
      case "alpha-mix": {
        let clampedRanges: readonly { readonly start: Rational; readonly end: Rational }[] | undefined;
        if (node.ranges !== undefined && activeStart !== undefined && activeEnd !== undefined) {
          clampedRanges = node.ranges.flatMap(r => {
            const rStart = exactTemporalRational(r.start);
            const rEnd = exactTemporalRational(r.end);
            if (!rangesOverlap(rStart, rEnd, activeStart, activeEnd)) return [];
            return [{ start: maxRational(activeStart, rStart), end: minRational(activeEnd, rEnd) }];
          });
          if (clampedRanges.length === 0) {
            result = node.input === undefined ? null : normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
            break;
          }
        }
        const effect = normalizeNode(currentGraph, node.effect, origin, activeStart, activeEnd, endSlackFrames);
        if (node.input === undefined && effect === null) { result = null; break; }
        const input = node.input === undefined ? undefined : normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        if (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "alpha-mix",
          mode: node.mode,
          invert: node.invert,
          ...(node.feather === undefined ? {} : { feather: node.feather }),
          ...(node.featherParam === undefined ? {} : { featherParam: node.featherParam }),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
          ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: normalizeAnimatedParams(node.animatedParams, activeStart, activeEnd) }),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          ...(node.ranges === undefined ? {} : {
            ranges: origin === undefined
              ? node.ranges
              : clampedRanges !== undefined
                ? clampedRanges.map(r => ({
                    start: rationalKey(subtractRational(r.start, origin)),
                    end: rationalKey(subtractRational(r.end, origin)),
                  }))
                : node.ranges.map(r => normalizeRangeRelative(r, origin)),
          }),
          ...(input === undefined ? {} : { input }),
          effect,
          matte: normalizeNode(currentGraph, node.matte, origin, activeStart, activeEnd, endSlackFrames),
        });
        break;
      }
      case "blur": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        if (child === null) { result = null; break; }
        hasHeavyDynamic = true;
        if (node.blur.animatedParams !== undefined && Object.keys(node.blur.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "blur",
          blur: normalizeSpecAnimatedParams(node.blur, activeStart, activeEnd),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          input: child,
        });
        break;
      }
      case "border": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        if (child === null) { result = null; break; }
        if (node.border.animatedParams !== undefined && Object.keys(node.border.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "border",
          border: normalizeSpecAnimatedParams(node.border, activeStart, activeEnd),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          input: child,
        });
        break;
      }
      case "shadow": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        if (child === null) { result = null; break; }
        hasHeavyDynamic = true;
        if (node.shadow.animatedParams !== undefined && Object.keys(node.shadow.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "shadow",
          shadow: normalizeSpecAnimatedParams(node.shadow, activeStart, activeEnd),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          input: child,
        });
        break;
      }
      case "dissolve": {
        const outgoing = normalizeNode(currentGraph, node.outgoing, origin, activeStart, activeEnd, endSlackFrames);
        const incoming = normalizeNode(currentGraph, node.incoming, origin, activeStart, activeEnd, endSlackFrames);
        if (outgoing === null && incoming === null) { result = null; break; }
        hasAnimatedNode = true;
        result = digestNormalized({
          kind: "dissolve",
          dissolve: normalizeSpecAnimatedParams(node.dissolve, activeStart, activeEnd),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          outgoing,
          incoming,
        });
        break;
      }
      case "rgb-transfer": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        if (child === null) { result = null; break; }
        if (node.builtinEvaluator !== undefined
          || node.evaluate !== undefined
          || (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0)
          || (node.transfer.detail?.grain ?? 0) > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "rgb-transfer",
          transfer: node.transfer,
          ...(node.builtinEvaluator === undefined ? {} : { builtinEvaluator: node.builtinEvaluator }),
          evaluate: node.evaluate,
          data: node.data,
          ...(node.animatedParams === undefined ? {} : { animatedParams: normalizeAnimatedParams(node.animatedParams, activeStart, activeEnd) }),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          input: child,
        });
        break;
      }
      case "color-space-convert": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        result = child === null ? null : digestNormalized({
          kind: "color-space-convert",
          direction: node.direction,
          input: child,
        });
        break;
      }
      case "spatial": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd, endSlackFrames);
        if (child === null) { result = null; break; }
        if (node.spatial.builtinEvaluator !== undefined
          || node.spatial.evaluate !== undefined
          || (node.spatial.animatedParams !== undefined && Object.keys(node.spatial.animatedParams).length > 0)) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "spatial",
          spatial: normalizeSpecAnimatedParams(node.spatial, activeStart, activeEnd),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          input: child,
        });
        break;
      }
      case "temporal": {
        const expanded = expandTemporalWindow(
          activeStart,
          activeEnd,
          endSlackFrames,
          temporalOperatorFrameRadius({ kind: "temporal", ...node.temporal }, rate),
          rate,
        );
        const child = normalizeNode(currentGraph, node.input, origin, expanded.start, expanded.end, expanded.endSlack);
        const childDynamic = hasAnimatedNode;
        if (child === null) { result = null; break; }
        if (node.temporal.semantics === "shutter") {
          if (childDynamic) hasHeavyDynamic = true;
        } else {
          hasHeavyDynamic = true;
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "temporal",
          temporal: node.temporal,
          input: child,
        });
        break;
      }
      case "path-mask": {
        if (node.pathMask.animatedParams !== undefined && Object.keys(node.pathMask.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "path-mask",
          pathMask: normalizeSpecAnimatedParams(node.pathMask, activeStart, activeEnd),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
        });
        break;
      }
      case "shader": {
        let sourceOccurrenceTiming: unknown;
        if (node.sourceOccurrence !== undefined) {
          const occ = picture.occurrences[node.sourceOccurrence];
          if (occ !== undefined) {
            if (activeStart !== undefined && activeEnd !== undefined) {
              const parentRange = occurrenceParentRange(occ);
              const oStart = exactTemporalRational(parentRange.start);
              const oEnd = exactTemporalRational(parentRange.end);
              if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) { result = null; break; }
            }
            sourceOccurrenceTiming = {
              relStart: origin === undefined
                ? rationalKey(exactTemporalRational(occ.placement.start))
                : relRationalKey(occ.placement.start, origin),
              active: {
                start: rationalKey(exactTemporalRational(occ.placement.active.start)),
                end: rationalKey(exactTemporalRational(occ.placement.active.end)),
              },
              picture: occ.picture?.kind === "signal"
                ? { kind: "signal", mapping: normalizeTemporalMap(occ.picture.mapping) }
                : { kind: "constant" },
            };
          }
        }
        const shSupport = shaderNodeTemporalSupport(node.shader, rate);
        const hasFeedback = node.shader.feedback !== undefined;
        const hasAov = node.shader.aovInputs !== undefined && Object.keys(node.shader.aovInputs).length > 0;
        const hasTemporalWindow = totalTemporalBackFrames(shSupport.self) > 0 || shSupport.self.fwd > 0;
        const selfExpanded = hasTemporalWindow
          ? expandTemporalWindow(activeStart, activeEnd, endSlackFrames, shSupport.self, rate)
          : { start: activeStart, end: activeEnd, endSlack: endSlackFrames };
        const entries = Object.keys(node.inputs).sort().map(k => {
          const inputSpec = shSupport.forInput(k);
          const expanded = totalTemporalBackFrames(inputSpec) > 0 || inputSpec.fwd > 0
            ? expandTemporalWindow(activeStart, activeEnd, endSlackFrames, inputSpec, rate)
            : { start: activeStart, end: activeEnd, endSlack: endSlackFrames };
          return [
            k,
            normalizeNode(currentGraph, node.inputs[k]!, origin, expanded.start, expanded.end, expanded.endSlack),
          ];
        });
        const canRenderWithoutInputs = hasFeedback
          || node.sourceOccurrence !== undefined
          || node.shader.spatial === "render"
          || Boolean(node.shader.spatial?.includeReference);
        if (!canRenderWithoutInputs && entries.length > 0 && entries.every(([, v]) => v === null)) { result = null; break; }
        if (hasFeedback) hasSequential = true;
        if (node.shader.passes.length >= 3 || hasTemporalWindow || hasFeedback || hasAov) hasHeavyDynamic = true;
        if (hasFeedback
          || node.shader.evaluate !== undefined
          || hasTemporalWindow
          || (node.shader.uniformBindings !== undefined && Object.keys(node.shader.uniformBindings).length > 0)
          || (node.shader.animatedParams !== undefined && Object.keys(node.shader.animatedParams).length > 0)
          || shaderUsesTimeUniforms(node.shader.passes)) {
          hasAnimatedNode = true;
        }
        const deps = (node.dependencies ?? []).map(dep => ({
          id: dep.id,
          kind: dep.kind,
          mediaType: dep.resource.mediaType,
          address: dep.resource.address,
          fingerprint: trackResource(dep.resource.address),
        }));
        result = digestNormalized({
          kind: "shader",
          ...(sourceOccurrenceTiming === undefined ? {} : { sourceOccurrence: sourceOccurrenceTiming }),
          shader: normalizeSpecAnimatedParams(node.shader, selfExpanded.start, selfExpanded.end),
          controls: normalizeControlMappings(node.controlMappings, origin, selfExpanded.start, selfExpanded.end),
          deps,
          inputs: entries,
        });
        break;
      }
      case "canvas": {
        let sourceOccurrenceTiming: unknown;
        if (node.sourceOccurrence !== undefined) {
          const occ = picture.occurrences[node.sourceOccurrence];
          if (occ !== undefined) {
            if (activeStart !== undefined && activeEnd !== undefined) {
              const parentRange = occurrenceParentRange(occ);
              const oStart = exactTemporalRational(parentRange.start);
              const oEnd = exactTemporalRational(parentRange.end);
              if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) { result = null; break; }
            }
            sourceOccurrenceTiming = {
              relStart: origin === undefined
                ? rationalKey(exactTemporalRational(occ.placement.start))
                : relRationalKey(occ.placement.start, origin),
              active: {
                start: rationalKey(exactTemporalRational(occ.placement.active.start)),
                end: rationalKey(exactTemporalRational(occ.placement.active.end)),
              },
              picture: occ.picture?.kind === "signal"
                ? { kind: "signal", mapping: normalizeTemporalMap(occ.picture.mapping) }
                : { kind: "constant" },
            };
          }
        }
        const seqPreroll = canvasSequentialPrerollFrames(node.visual.temporal, rate);
        const expanded = seqPreroll > 0
          ? expandTemporalWindow(activeStart, activeEnd, endSlackFrames, { back: 0, fwd: 0, prerollBack: seqPreroll }, rate)
          : { start: activeStart, end: activeEnd, endSlack: endSlackFrames };
        const entries = Object.keys(node.inputs).sort().map(k => [
          k,
          normalizeNode(currentGraph, node.inputs[k]!, origin, expanded.start, expanded.end, expanded.endSlack),
        ]);
        hasDynamicVisual = true;
        hasAnimatedNode = true;
        if (node.visual.temporal?.mode === "sequential") hasSequential = true;
        if (node.visual.prepare !== undefined || node.visual.temporal?.mode === "sequential") hasHeavyDynamic = true;
        const deps = (node.visual.dependencies ?? []).map(dep => ({
          id: dep.id,
          kind: dep.kind,
          mediaType: dep.resource.mediaType,
          address: dep.resource.address,
          fingerprint: trackResource(dep.resource.address),
        }));
        result = digestNormalized({
          kind: "canvas",
          ...(sourceOccurrenceTiming === undefined ? {} : { sourceOccurrence: sourceOccurrenceTiming }),
          visual: { setup: node.visual.setup, prepare: node.visual.prepare, data: node.visual.data, outset: node.visual.outset, temporal: node.visual.temporal, deps },
          ...(node.animatedParams === undefined ? {} : { animatedParams: normalizeAnimatedParams(node.animatedParams, expanded.start, expanded.end) }),
          controls: normalizeControlMappings(node.controlMappings, origin, expanded.start, expanded.end),
          inputs: entries,
        });
        break;
      }
      case "space-3d": {
        const entries = Object.entries(node.inputs)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, childId]) => [name, normalizeNode(currentGraph, childId, origin, activeStart, activeEnd, endSlackFrames)] as const);
        if (entries.length > 0 && entries.every(([, v]) => v === null)) {
          result = null;
          break;
        }
        hasAnimatedNode = true;
        const activeEntries = entries.filter(([, v]) => v !== null);
        const activeInputNames = new Set(activeEntries.map(([name]) => name));
        const activeSurfaceIndices = new Set<number>();
        const activeSurfaces = node.space3d.surfaces.filter((s, idx) => {
          if (activeInputNames.has(s.id)) {
            activeSurfaceIndices.add(idx);
            return true;
          }
          return false;
        });
        result = digestNormalized({
          kind: "space-3d",
          surfaces: activeSurfaces,
          ...(node.space3d.builtinEvaluator === undefined ? {} : { builtinEvaluator: node.space3d.builtinEvaluator }),
          evaluate: node.space3d.evaluate,
          data: normalize3dDomainData(node.space3d.data, activeStart, activeEnd, activeSurfaceIndices),
          ...(node.space3d.animatedParams === undefined ? {} : {
            animatedParams: normalizeAnimatedParams(node.space3d.animatedParams, activeStart, activeEnd),
          }),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          inputs: activeEntries,
        });
        break;
      }
      case "composition": {
        const stage0 = node.mapping.stages[0];
        if (activeStart !== undefined && activeEnd !== undefined && stage0 !== undefined) {
          const cStart = exactTemporalRational(node.start);
          const cEnd = exactTemporalRational(addExactTemporalValues(node.start, stage0.target.duration));
          if (!rangesOverlap(cStart, cEnd, activeStart, activeEnd)) { result = null; break; }
        }
        hasAnimatedNode = true;
        const childGraph = node.child;
        const childTree = childGraph.picture === undefined
          ? null
          : normalizeNode(childGraph, childGraph.picture.root, undefined, undefined, undefined);
        result = digestNormalized({
          kind: "composition",
          relStart: origin === undefined ? rationalKey(exactTemporalRational(node.start)) : relRationalKey(node.start, origin),
          mapping: normalizeTemporalMap(node.mapping),
          colorSpace: childGraph.picture?.colorSpace ?? "srgb",
          child: childTree,
        });
        break;
      }
      default: {
        const _exhaustive: never = node;
        result = _exhaustive;
        break;
      }
    }

    const nodeAnimated = hasAnimatedNode;
    const nodeSequential = hasSequential;
    hasAnimatedNode = outerAnimated || nodeAnimated;
    hasSequential = outerSequential || nodeSequential;
    nodeMemo.set(memoKey, { digest: result, animated: nodeAnimated, sequential: nodeSequential });
    return result;
  };

  const tree = graph.picture === undefined
    ? null
    : normalizeNode(graph, graph.picture.root, segStart, segStart, segEnd, 1);

  const payload = {
    v: SEGMENT_SIGNATURE_VERSION,
    frameCount,
    frameRate: rationalKey(rational(BigInt(rate.numerator), BigInt(rate.denominator))),
    canvas,
    quality,
    codec,
    bitrate,
    colorSpace: graph.picture?.colorSpace ?? "srgb",
    displayTransform: graph.picture?.colorSpace === "linear-srgb"
      ? (graph.picture.displayTransform ?? "standard")
      : "standard",
    tree,
  };
  const signature = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);

  const videoCount = videoOccurrences.size;
  let kind: NleRenderSegmentKind;
  if (videoCount === 0 && !hasDynamicVisual && !hasAnimatedNode) {
    kind = "still";
  } else if (!hasSequential && !hasHeavyDynamic && videoCount <= 3) {
    kind = "light";
  } else {
    kind = "heavy";
  }

  return { signature, kind, hasSequential };
}

/**
 * Pure-function cut-aligned segment planner over Lowered IR (`CompilationGraph`).
 * Captures media, OffscreenCanvas 2D/WebGL/WebGPU leaves, Lottie, Three.js (`scene.ts`), WGSL shaders,
 * LUTs, fonts, and component private assets with zero manual path-diff invalidation tables.
 */
export function planNleRenderSegments(
  graph: CompilationGraph,
  options: PlanNleRenderSegmentsOptions,
): NleRenderSegmentPlan {
  const totalFrames = exactTemporalFrameCount(graph.domain.duration, options.frameRate);
  const canvas = {
    width: options.canvas.width,
    height: options.canvas.height,
    background: options.canvas.background,
  };
  const fps = Math.max(1, options.frameRate.numerator / options.frameRate.denominator);
  const codec = options.codec ?? "h264";
  const bitrate = options.bitrate ?? computeH264TargetBitrate(options.quality, canvas.width, canvas.height, fps);
  const colorSpace: "srgb" | "linear-srgb" = graph.picture?.colorSpace ?? "srgb";
  const displayTransform: "standard" | "filmic" | "agx" = colorSpace === "linear-srgb"
    ? (graph.picture?.displayTransform ?? "standard")
    : "standard";
  if (totalFrames <= 0) {
    return {
      composition: options.composition,
      frameRate: options.frameRate,
      canvas,
      quality: options.quality,
      codec,
      bitrate,
      colorSpace,
      displayTransform,
      totalFrames: 0,
      segments: [],
    };
  }
  const fingerprint = (address: string): string => options.resourceVersion(address) ?? "missing";
  const boundaries = collectBoundaryFrames(graph, options.frameRate, totalFrames);
  const naturalSpans = buildNaturalSpans(boundaries, options.frameRate);
  const maxHeavyFrames = Math.max(1, Math.round(4 * fps));
  const segments: NleRenderSegmentDescriptor[] = [];

  for (let spanIdx = 0; spanIdx < naturalSpans.length; spanIdx += 1) {
    const span = naturalSpans[spanIdx]!;
    const spanKey = `span-${spanIdx}-${span.end - span.start}`;
    const whole = normalizeSegmentFromGraph(
      graph,
      span.start,
      span.end,
      options.frameRate,
      canvas,
      options.quality,
      codec,
      bitrate,
      fingerprint,
    );
    // Keep plain `light` video and `still` spans unfragmented regardless of duration;
    // only subdivide long `heavy` spans into ~4s origin-anchored sub-segments.
    if (whole.kind !== "heavy" || (span.end - span.start) <= maxHeavyFrames) {
      segments.push({
        index: segments.length,
        startFrame: span.start,
        endFrameExclusive: span.end,
        frameCount: span.end - span.start,
        signature: whole.signature,
        kind: whole.kind,
        spanKey,
        hasSequential: whole.hasSequential,
      });
      continue;
    }
    const subSpans = subdivideHeavySpan(span, spanKey, options.frameRate);
    for (const sub of subSpans) {
      const normalized = normalizeSegmentFromGraph(
        graph,
        sub.startFrame,
        sub.endFrameExclusive,
        options.frameRate,
        canvas,
        options.quality,
        codec,
        bitrate,
        fingerprint,
      );
      segments.push({
        index: segments.length,
        startFrame: sub.startFrame,
        endFrameExclusive: sub.endFrameExclusive,
        frameCount: sub.endFrameExclusive - sub.startFrame,
        signature: normalized.signature,
        kind: normalized.kind,
        spanKey: sub.spanKey,
        hasSequential: normalized.hasSequential,
      });
    }
  }
  return {
    composition: options.composition,
    frameRate: options.frameRate,
    canvas,
    quality: options.quality,
    codec,
    bitrate,
    colorSpace,
    displayTransform,
    totalFrames,
    segments,
  };
}
