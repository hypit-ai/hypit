import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { isHtmlCanvasVisual, isHtmlShaderVisual, shaderUsesTimeUniforms, type HtmlCanvas, type HtmlRasterRequest } from "@hypit/picture-program";
import {
  addExactTemporalValues,
  compareRational,
  exactTemporalFrameCount,
  exactTemporalRational,
  subtractRational,
  type ExactTemporalValue,
  type Rational,
  type TemporalMap,
  type TemporalRange,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { occurrenceParentRange } from "./compiler/occurrence.js";
import type { CompilationGraph, PictureNode, PictureNodeId, PictureOccurrence } from "./compiler/types.js";

const SEGMENT_SIGNATURE_VERSION = 5;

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
  readonly quality: HtmlRasterRequest["quality"];
  readonly totalFrames: number;
  readonly segments: readonly NleRenderSegmentDescriptor[];
};

export type PlanNleRenderSegmentsOptions = {
  readonly composition: string;
  readonly frameRate: TemporalRate;
  readonly canvas: HtmlCanvas;
  readonly quality: HtmlRasterRequest["quality"];
  /** Optional custom file fingerprint resolver (defaults to statSync size:mtimeMs). */
  readonly fileFingerprint?: (address: string) => string;
};

function defaultFileFingerprint(address: string): string {
  try {
    const info = statSync(address);
    return `${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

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
        case "spatial":
        case "temporal":
          visit(node.input);
          break;
        case "dissolve":
          visit(node.outgoing);
          visit(node.incoming);
          break;
        case "alpha-mask":
          visit(node.content);
          visit(node.matte);
          break;
        case "alpha-mix":
          for (const range of node.ranges) {
            addTime(range.start);
            addTime(range.end);
          }
          visit(node.input);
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
  }));
}

function normalizeControlMappings(
  mappings: Readonly<Record<string, TemporalMap>> | undefined,
): unknown {
  if (mappings === undefined) return undefined;
  const keys = Object.keys(mappings).sort();
  if (keys.length === 0) return undefined;
  return keys.map(k => [k, normalizeTemporalMap(mappings[k]!)]);
}

function normalizeSegmentFromGraph(
  graph: CompilationGraph,
  startFrame: number,
  endFrameExclusive: number,
  rate: TemporalRate,
  canvas: HtmlCanvas,
  quality: HtmlRasterRequest["quality"],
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

  let videoCount = 0;
  let hasDynamicVisual = false;
  let hasAnimatedNode = false;
  let hasHeavyDynamic = false;
  let hasSequential = false;

  const normalizeOccurrence = (occ: PictureOccurrence, origin: Rational | undefined): unknown => {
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
      if (isSignal) videoCount += 1;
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

    // Visual source: HTML / CSS / SVG / JS Canvas2D / Three.js / Lottie / Shader
    const visual = occ.content.visual;
    const deps = (visual.dependencies ?? []).map(dep => ({
      id: dep.id,
      kind: dep.kind,
      mediaType: dep.resource.mediaType,
      address: dep.resource.address,
      fingerprint: trackResource(dep.resource.address),
    }));

    if (isHtmlCanvasVisual(visual)) {
      hasDynamicVisual = true;
      if (visual.temporal?.mode === "sequential") hasSequential = true;
      if (visual.prepare !== undefined || visual.temporal?.mode === "sequential") hasHeavyDynamic = true;
      return {
        kind: "canvas-visual",
        relStart,
        active: localActive,
        setup: visual.setup,
        prepare: visual.prepare,
        data: visual.data,
        temporal: visual.temporal,
        deps,
        picture: occ.picture?.kind === "signal"
          ? { kind: "signal", mapping: normalizeTemporalMap(occ.picture.mapping) }
          : { kind: "constant" },
      };
    }

    if (isHtmlShaderVisual(visual)) {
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
    }

    if (visual.setup !== undefined) hasDynamicVisual = true;
    return {
      kind: "html-visual",
      relStart,
      active: localActive,
      html: visual.html,
      css: visual.css,
      setup: visual.setup,
      data: visual.data,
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
  ): unknown => {
    const picture = currentGraph.picture;
    if (picture === undefined) return null;
    const node: PictureNode | undefined = picture.nodes[nodeId];
    if (node === undefined) return null;

    switch (node.kind) {
      case "transparent":
        return null;
      case "use": {
        const occ = picture.occurrences[node.occurrence];
        if (occ === undefined) return null;
        if (activeStart !== undefined && activeEnd !== undefined) {
          const parentRange = occurrenceParentRange(occ);
          const oStart = exactTemporalRational(parentRange.start);
          const oEnd = exactTemporalRational(parentRange.end);
          if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) return null;
        }
        if (node.animatedParams !== undefined) hasAnimatedNode = true;
        return {
          kind: "use",
          occurrence: normalizeOccurrence(occ, origin),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings) }),
        };
      }
      case "restrict": {
        if (activeStart !== undefined && activeEnd !== undefined) {
          const rStart = exactTemporalRational(node.range.start);
          const rEnd = exactTemporalRational(node.range.end);
          if (!rangesOverlap(rStart, rEnd, activeStart, activeEnd)) return null;
        }
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        return {
          kind: "restrict",
          range: origin === undefined ? node.range : normalizeRangeRelative(node.range, origin),
          input: child,
        };
      }
      case "over": {
        const children = node.inputs
          .map(id => normalizeNode(currentGraph, id, origin, activeStart, activeEnd))
          .filter(value => value !== null);
        if (children.length === 0) return null;
        return children.length === 1 && !node.isolate
          ? children[0]
          : { kind: "over", ...(node.isolate ? { isolate: true } : {}), inputs: children };
      }
      case "crop": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        return { kind: "crop", region: node.region, input: child };
      }
      case "remap": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        return { kind: "remap", mapping: node.mapping, input: child };
      }
      case "composite": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        return { kind: "composite", opacity: node.opacity, blendMode: node.blendMode, input: child };
      }
      case "alpha-mask": {
        const content = normalizeNode(currentGraph, node.content, origin, activeStart, activeEnd);
        if (content === null) return null;
        const matte = normalizeNode(currentGraph, node.matte, origin, activeStart, activeEnd);
        if (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "alpha-mask",
          mode: node.mode,
          invert: node.invert,
          ...(node.feather === undefined ? {} : { feather: node.feather }),
          ...(node.featherParam === undefined ? {} : { featherParam: node.featherParam }),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
          ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings) }),
          content,
          matte,
        };
      }
      case "alpha-mix": {
        if (activeStart !== undefined && activeEnd !== undefined) {
          const active = node.ranges.some(r =>
            rangesOverlap(exactTemporalRational(r.start), exactTemporalRational(r.end), activeStart, activeEnd),
          );
          if (!active) {
            return normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
          }
        }
        if (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "alpha-mix",
          mode: node.mode,
          invert: node.invert,
          ...(node.feather === undefined ? {} : { feather: node.feather }),
          ...(node.featherParam === undefined ? {} : { featherParam: node.featherParam }),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
          ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings) }),
          ranges: origin === undefined ? node.ranges : node.ranges.map(r => normalizeRangeRelative(r, origin)),
          input: normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd),
          effect: normalizeNode(currentGraph, node.effect, origin, activeStart, activeEnd),
          matte: normalizeNode(currentGraph, node.matte, origin, activeStart, activeEnd),
        };
      }
      case "blur": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        hasHeavyDynamic = true;
        if (node.blur.animatedParams !== undefined && Object.keys(node.blur.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "blur",
          blur: node.blur,
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings) }),
          input: child,
        };
      }
      case "border": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        if (node.border.animatedParams !== undefined && Object.keys(node.border.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "border",
          border: node.border,
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings) }),
          input: child,
        };
      }
      case "shadow": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        hasHeavyDynamic = true;
        if (node.shadow.animatedParams !== undefined && Object.keys(node.shadow.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "shadow",
          shadow: node.shadow,
          ...(node.controlMappings === undefined ? {} : { controls: normalizeControlMappings(node.controlMappings) }),
          input: child,
        };
      }
      case "dissolve": {
        const outgoing = normalizeNode(currentGraph, node.outgoing, origin, activeStart, activeEnd);
        const incoming = normalizeNode(currentGraph, node.incoming, origin, activeStart, activeEnd);
        if (outgoing === null && incoming === null) return null;
        hasAnimatedNode = true;
        return {
          kind: "dissolve",
          dissolve: node.dissolve,
          controls: normalizeControlMappings(node.controlMappings),
          outgoing,
          incoming,
        };
      }
      case "rgb-transfer": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        if (node.evaluate !== undefined
          || (node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0)
          || (node.transfer.detail?.grain ?? 0) > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "rgb-transfer",
          transfer: node.transfer,
          evaluate: node.evaluate,
          data: node.data,
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          controls: normalizeControlMappings(node.controlMappings),
          input: child,
        };
      }
      case "spatial": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        if (node.spatial.evaluate !== undefined
          || (node.spatial.animatedParams !== undefined && Object.keys(node.spatial.animatedParams).length > 0)) {
          hasAnimatedNode = true;
        }
        return {
          kind: "spatial",
          spatial: node.spatial,
          controls: normalizeControlMappings(node.controlMappings),
          input: child,
        };
      }
      case "temporal": {
        const child = normalizeNode(currentGraph, node.input, origin, activeStart, activeEnd);
        if (child === null) return null;
        hasHeavyDynamic = true;
        hasAnimatedNode = true;
        return {
          kind: "temporal",
          temporal: node.temporal,
          input: child,
        };
      }
      case "path-mask": {
        if (node.pathMask.animatedParams !== undefined && Object.keys(node.pathMask.animatedParams).length > 0) {
          hasAnimatedNode = true;
        }
        return {
          kind: "path-mask",
          pathMask: node.pathMask,
          controls: normalizeControlMappings(node.controlMappings),
        };
      }
      case "shader": {
        const entries = Object.keys(node.inputs).sort().map(k => [
          k,
          normalizeNode(currentGraph, node.inputs[k]!, origin, activeStart, activeEnd),
        ]);
        if (entries.length > 0 && entries.every(([, v]) => v === null)) return null;
        if (node.sourceOccurrence !== undefined) {
          const occ = picture.occurrences[node.sourceOccurrence];
          if (occ !== undefined && activeStart !== undefined && activeEnd !== undefined) {
            const parentRange = occurrenceParentRange(occ);
            const oStart = exactTemporalRational(parentRange.start);
            const oEnd = exactTemporalRational(parentRange.end);
            if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) return null;
          }
        }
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
        return {
          kind: "shader",
          shader: node.shader,
          controls: normalizeControlMappings(node.controlMappings),
          deps,
          inputs: entries,
        };
      }
      case "canvas": {
        const entries = Object.keys(node.inputs).sort().map(k => [
          k,
          normalizeNode(currentGraph, node.inputs[k]!, origin, activeStart, activeEnd),
        ]);
        if (entries.length > 0 && entries.every(([, v]) => v === null)) return null;
        if (node.sourceOccurrence !== undefined) {
          const occ = picture.occurrences[node.sourceOccurrence];
          if (occ !== undefined && activeStart !== undefined && activeEnd !== undefined) {
            const parentRange = occurrenceParentRange(occ);
            const oStart = exactTemporalRational(parentRange.start);
            const oEnd = exactTemporalRational(parentRange.end);
            if (!rangesOverlap(oStart, oEnd, activeStart, activeEnd)) return null;
          }
        }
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
        return {
          kind: "canvas",
          visual: { setup: node.visual.setup, prepare: node.visual.prepare, data: node.visual.data, temporal: node.visual.temporal, deps },
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          controls: normalizeControlMappings(node.controlMappings),
          inputs: entries,
        };
      }
      case "composition": {
        const stage0 = node.mapping.stages[0];
        if (activeStart !== undefined && activeEnd !== undefined && stage0 !== undefined) {
          const cStart = exactTemporalRational(node.start);
          const cEnd = exactTemporalRational(addExactTemporalValues(node.start, stage0.target.duration));
          if (!rangesOverlap(cStart, cEnd, activeStart, activeEnd)) return null;
        }
        hasAnimatedNode = true;
        const childGraph = node.child;
        const childTree = childGraph.picture === undefined
          ? null
          : normalizeNode(childGraph, childGraph.picture.root, undefined, undefined, undefined);
        return {
          kind: "composition",
          relStart: origin === undefined ? rationalKey(exactTemporalRational(node.start)) : relRationalKey(node.start, origin),
          mapping: normalizeTemporalMap(node.mapping),
          child: childTree,
        };
      }
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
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
    tree,
  };
  const signature = createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 32);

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
 * Captures media, HTML/CSS/SVG, JS Canvas2D, Lottie, Three.js (`scene.ts`), WGSL shaders,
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
  if (totalFrames <= 0) {
    return {
      composition: options.composition,
      frameRate: options.frameRate,
      canvas,
      quality: options.quality,
      totalFrames: 0,
      segments: [],
    };
  }
  const fingerprint = options.fileFingerprint ?? defaultFileFingerprint;
  const boundaries = collectBoundaryFrames(graph, options.frameRate, totalFrames);
  const naturalSpans = buildNaturalSpans(boundaries, options.frameRate);
  const fps = Math.max(1, options.frameRate.numerator / options.frameRate.denominator);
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
    totalFrames,
    segments,
  };
}
