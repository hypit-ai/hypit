import { createHash } from "node:crypto";
import { isPictureCanvasVisual, shaderUsesTimeUniforms, type PictureCanvas, type PictureRasterRequest } from "@hypit/picture-program";
import { computeH264TargetBitrate } from "@hypit/picture-program/video";
import {
  addExactTemporalValues,
  addRational,
  compareRational,
  exactTemporalFrameCount,
  exactTemporalRational,
  multiplyRational,
  rational,
  subtractRational,
  type ExactTemporalValue,
  type Rational,
  type TemporalMap,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { occurrenceParentRange } from "./compiler/occurrence.js";
import type { CompilationGraph, PictureNode, PictureNodeId, PictureOccurrence } from "./compiler/types.js";

const SEGMENT_SIGNATURE_VERSION = 10;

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

function rationalToFrame(r: Rational, rate: TemporalRate): number {
  const num = r.numerator * BigInt(rate.numerator);
  const den = r.denominator * BigInt(rate.denominator);
  return Math.round(Number(num) / Number(den));
}

function collectBoundaryFrames(
  graph: CompilationGraph,
  rate: TemporalRate,
  totalFrames: number,
): readonly number[] {
  const boundaries = new Set<number>([0, totalFrames]);
  const addTime = (value: ExactTemporalValue) => {
    const frame = Math.max(0, Math.min(totalFrames, rationalToFrame(exactTemporalRational(value), rate)));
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

function normalizeTemporalMap(map: TemporalMap): unknown {
  return map.stages.map(stage => ({
    duration: rationalKey(exactTemporalRational(stage.target.duration)),
    pieces: stage.pieces,
    ...(stage.posterize === undefined ? {} : { posterize: stage.posterize }),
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
    const posterize = stage.posterize === undefined ? {} : { posterize: stage.posterize };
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
            ...(piece.wrap === undefined ? {} : { wrap: piece.wrap }),
            ...(piece.holdSide === undefined ? {} : { holdSide: piece.holdSide }),
          }];
        }
        return [{
          kind: "cubic",
          target: normalizeRangeRelative(piece.target, origin),
          sourceAtStart: piece.sourceAtStart,
          sourceControl1: piece.sourceControl1,
          sourceControl2: piece.sourceControl2,
          sourceAtEnd: piece.sourceAtEnd,
        }];
      });
      return { pieces, ...posterize };
    }
    return { pieces: stage.pieces, ...posterize };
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
  const nodeMemo = new Map<string, { readonly digest: string | null; readonly animated: boolean }>();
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
      if (isSignal) videoOccurrences.add(`${graphId}\0${occurrenceId}`);
      const fp = trackResource(media.resource.address);
      return {
        kind: "media",
        relStart,
        active: localActive,
        address: media.resource.address,
        mediaType: media.resource.mediaType,
        fingerprint: fp,
        interpretation: media.interpretation.picture?.interpretation,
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
    if (shader.evaluate !== undefined
      || (shader.uniformBindings !== undefined && Object.keys(shader.uniformBindings).length > 0)
      || (shader.animatedParams !== undefined && Object.keys(shader.animatedParams).length > 0)
      || shaderUsesTimeUniforms(shader.passes)) {
      hasDynamicVisual = true;
    }
    if (shader.passes.length >= 3) hasHeavyDynamic = true;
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
  ): string | null => {
    const picture = currentGraph.picture;
    if (picture === undefined) return null;
    const node: PictureNode | undefined = picture.nodes[nodeId];
    if (node === undefined) return null;

    const memoKey = `${currentGraph.id}\0${nodeId}\0${origin === undefined ? "" : rationalKey(origin)}\0${activeStart === undefined ? "" : rationalKey(activeStart)}\0${activeEnd === undefined ? "" : rationalKey(activeEnd)}`;
    const cached = nodeMemo.get(memoKey);
    if (cached !== undefined) {
      if (cached.animated) hasAnimatedNode = true;
      return cached.digest;
    }

    const outerAnimated = hasAnimatedNode;
    hasAnimatedNode = false;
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
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
        });
        break;
      }
      case "restrict": {
        const rStart = exactTemporalRational(node.range.start);
        const rEnd = exactTemporalRational(node.range.end);
        let childStart: Rational = rStart;
        let childEnd: Rational = rEnd;
        if (activeStart !== undefined && activeEnd !== undefined) {
          if (!rangesOverlap(rStart, rEnd, activeStart, activeEnd)) { result = null; break; }
          childStart = maxRational(activeStart, rStart);
          childEnd = minRational(activeEnd, rEnd);
        }
        const child = normalizeNode(currentGraph, node.input, origin, childStart, childEnd);
        if (child === null) { result = null; break; }
        // A restrict node whose range completely covers [activeStart, activeEnd] is an identity
        // operation on every frame in this segment window; elide it so full-span fast paths and
        // restricted spans (or out-of-window range trims) produce identical signatures.
        if (activeStart !== undefined && activeEnd !== undefined
          && compareRational(rStart, activeStart) <= 0
          && compareRational(rEnd, activeEnd) >= 0) {
          result = child;
          break;
        }
        const hashedRange = origin === undefined
          ? node.range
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
          .map(id => normalizeNode(currentGraph, id, origin, activeStart, activeEnd))
          .filter((value): value is string => value !== null);
        if (children.length === 0) { result = null; break; }
        result = children.length === 1 && !node.isolate
          ? children[0]!
          : digestNormalized({ kind: "over", ...(node.isolate ? { isolate: true } : {}), inputs: children });
        break;
      }
      case "crop": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        result = child === null ? null : digestNormalized({ kind: "crop", region: node.region, input: child });
        break;
      }
      case "remap": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        result = child === null ? null : digestNormalized({ kind: "remap", mapping: node.mapping, input: child });
        break;
      }
      case "composite": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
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
            result = node.input === undefined ? null : normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
            break;
          }
        }
        const effect = normalizeNode(currentGraph, node.effect, origin, activeStart, activeEnd);
        if (node.input === undefined && effect === null) { result = null; break; }
        const input = node.input === undefined ? undefined : normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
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
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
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
          matte: normalizeNode(currentGraph, node.matte, origin, activeStart, activeEnd),
        });
        break;
      }
      case "blur": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) { result = null; break; }
        hasHeavyDynamic = true;
        if (node.blur.animatedParams !== undefined && Object.keys(node.blur.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "blur",
          blur: node.blur,
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          input: child,
        });
        break;
      }
      case "border": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) { result = null; break; }
        if (node.border.animatedParams !== undefined && Object.keys(node.border.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "border",
          border: node.border,
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          input: child,
        });
        break;
      }
      case "shadow": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) { result = null; break; }
        hasHeavyDynamic = true;
        if (node.shadow.animatedParams !== undefined && Object.keys(node.shadow.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "shadow",
          shadow: node.shadow,
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd) }),
          input: child,
        });
        break;
      }
      case "dissolve": {
        const outgoing = normalizeNode(currentGraph, node.outgoing, origin, activeStart, activeEnd);
        const incoming = normalizeNode(currentGraph, node.incoming, origin, activeStart, activeEnd);
        if (outgoing === null && incoming === null) { result = null; break; }
        hasAnimatedNode = true;
        result = digestNormalized({
          kind: "dissolve",
          dissolve: node.dissolve,
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          outgoing,
          incoming,
        });
        break;
      }
      case "rgb-transfer": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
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
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          input: child,
        });
        break;
      }
      case "color-space-convert": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        result = child === null ? null : digestNormalized({
          kind: "color-space-convert",
          direction: node.direction,
          input: child,
        });
        break;
      }
      case "spatial": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) { result = null; break; }
        if (node.spatial.builtinEvaluator !== undefined
          || node.spatial.evaluate !== undefined
          || (node.spatial.animatedParams !== undefined && Object.keys(node.spatial.animatedParams).length > 0)) {
          hasAnimatedNode = true;
        }
        result = digestNormalized({
          kind: "spatial",
          spatial: node.spatial,
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          input: child,
        });
        break;
      }
      case "temporal": {
        let childStart = activeStart;
        let childEnd = activeEnd;
        if (activeStart !== undefined && activeEnd !== undefined) {
          const shutter = "samples" in node.temporal
            ? Math.max(0, node.temporal.shutter)
            : Math.max(0, node.temporal.shutterAngle / 360);
          const anchor = node.temporal.anchor ?? "centered";
          const addBack = anchor === "trailing" ? shutter : anchor === "leading" ? 0 : shutter / 2;
          const addFwd = anchor === "leading" ? shutter : anchor === "trailing" ? 0 : shutter / 2;
          if (addBack > 0) {
            const backDuration: Rational = {
              numerator: BigInt(Math.ceil(addBack * 1_000_000)) * BigInt(rate.denominator),
              denominator: 1_000_000n * BigInt(rate.numerator),
            };
            childStart = subtractRational(activeStart, backDuration);
          }
          if (addFwd > 0) {
            const fwdDuration: Rational = {
              numerator: BigInt(Math.ceil(addFwd * 1_000_000)) * BigInt(rate.denominator),
              denominator: 1_000_000n * BigInt(rate.numerator),
            };
            childEnd = addRational(activeEnd, fwdDuration);
          }
        }
        const child = normalizeNode(currentGraph, node.input, origin, childStart, childEnd);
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
          pathMask: node.pathMask,
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
        });
        break;
      }
      case "shader": {
        if (node.sourceOccurrence !== undefined) {
          const occ = picture.occurrences[node.sourceOccurrence];
          if (occ !== undefined && activeStart !== undefined && activeEnd !== undefined) {
            const parentRange = occurrenceParentRange(occ);
            const oStart = exactTemporalRational(parentRange.start);
            const oEnd = exactTemporalRational(parentRange.end);
            if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) { result = null; break; }
          }
        }
        const entries = Object.keys(node.inputs).sort().map(k => [
          k,
          normalizeNode(currentGraph, node.inputs[k]!, origin, activeStart, activeEnd),
        ]);
        if (entries.length > 0 && entries.every(([, v]) => v === null)) { result = null; break; }
        if (node.shader.passes.length >= 3) hasHeavyDynamic = true;
        if (node.shader.evaluate !== undefined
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
          shader: node.shader,
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          deps,
          inputs: entries,
        });
        break;
      }
      case "canvas": {
        if (node.sourceOccurrence !== undefined) {
          const occ = picture.occurrences[node.sourceOccurrence];
          if (occ !== undefined && activeStart !== undefined && activeEnd !== undefined) {
            const parentRange = occurrenceParentRange(occ);
            const oStart = exactTemporalRational(parentRange.start);
            const oEnd = exactTemporalRational(parentRange.end);
            if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) { result = null; break; }
          }
        }
        const entries = Object.keys(node.inputs).sort().map(k => [
          k,
          normalizeNode(currentGraph, node.inputs[k]!, origin, activeStart, activeEnd),
        ]);
        if (entries.length > 0 && entries.every(([, v]) => v === null)) { result = null; break; }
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
          visual: { setup: node.visual.setup, prepare: node.visual.prepare, data: node.visual.data, outset: node.visual.outset, temporal: node.visual.temporal, deps },
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          inputs: entries,
        });
        break;
      }
      case "space-3d": {
        hasAnimatedNode = true;
        const entries = Object.entries(node.inputs)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, childId]) => [name, normalizeNode(currentGraph, childId, origin, activeStart, activeEnd)] as const);
        result = digestNormalized({
          kind: "space-3d",
          surfaces: node.space3d.surfaces,
          ...(node.space3d.builtinEvaluator === undefined ? {} : { builtinEvaluator: node.space3d.builtinEvaluator }),
          evaluate: node.space3d.evaluate,
          data: node.space3d.data,
          ...(node.space3d.animatedParams === undefined ? {} : { animatedParams: node.space3d.animatedParams }),
          controls: normalizeControlMappings(node.controlMappings, origin, activeStart, activeEnd),
          inputs: entries,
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
    hasAnimatedNode = outerAnimated || nodeAnimated;
    nodeMemo.set(memoKey, { digest: result, animated: nodeAnimated });
    return result;
  };

  const tree = graph.picture === undefined
    ? null
    : normalizeNode(graph, graph.picture.root, segStart, segStart, segEnd);

  const payload = {
    v: SEGMENT_SIGNATURE_VERSION,
    frameCount,
    frameRate: rate,
    canvas,
    quality,
    codec,
    bitrate,
    colorSpace: graph.picture?.colorSpace ?? "srgb",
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
  if (totalFrames <= 0) {
    return {
      composition: options.composition,
      frameRate: options.frameRate,
      canvas,
      quality: options.quality,
      codec,
      bitrate,
      colorSpace,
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
    totalFrames,
    segments,
  };
}
