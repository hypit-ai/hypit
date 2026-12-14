import type { HtmlPictureRect } from "./picture-space.js";
import { pictureNeedsColorSpaceTransform, type MediaResource, type PictureInterpretation } from "@hypit/media";
import { addRational, assertExactTemporalValue, exactTemporalRational, multiplyRational, rational, type ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  assertHtmlPictureAnimatedParams,
  assertHtmlPictureBlurProgram,
  assertHtmlPictureBorderProgram,
  assertHtmlPictureDissolveProgram,
  assertHtmlPicturePathMaskProgram,
  assertHtmlPictureShaderProgram,
  assertHtmlPictureShadowProgram,
  assertHtmlPictureSpace3dProgram,
  assertHtmlPictureSpatialProgram,
  assertHtmlPictureTemporalProgram,
  joinPictureTemporalMode,
  shaderUsesTimeUniforms,
  type HtmlPictureAnimatedTrack,
  type HtmlPictureBlendMode,
  type HtmlPictureBlurProgram,
  type HtmlPictureBorderProgram,
  type HtmlPictureDissolveProgram,
  type HtmlPictureOutset,
  type HtmlPicturePathMaskProgram,
  type HtmlPictureShaderProgram,
  type HtmlPictureShadowProgram,
  type HtmlPictureSpace3dProgram,
  type HtmlPictureSpatialProgram,
  type HtmlPictureTemporalProgram,
  type PictureBuiltinEvaluatorId,
  type PictureCompositorDocument,
  type PictureCompositorNode,
  type PictureNodeContract,
  type PictureNodeTemporalMode,
} from "./gpu-compositor.js";
import { analyzeHtmlTimeMapRange, assertHtmlTimeMap, type HtmlTimeMap } from "./time-map.js";
import { assertHtmlLut3d, packHtmlLut3d, type HtmlLut3d } from "./lut3d.js";
import { parseWgslParamsLayout } from "./wgsl-params.js";
import { canonicalCompositorNodePayload, compositorChildIds, hash128, hashLutTable } from "./compositor-graph.js";
import { optimizePictureGraph } from "./optimize-graph.js";
import { assertHtmlProgram, htmlArtifactUrl, recordHtmlProgramSuccessor } from "./program.js";
import type { HtmlPictureReconstruction } from "./reconstruction.js";
import { assertHtmlRgbTransfer, type HtmlRgbTransfer } from "./rgb-transfer.js";
import { assertHtmlCanvasVisual } from "./visual.js";
import type {
  HtmlArtifact,
  HtmlCanvas,
  HtmlCanvasVisual,
  HtmlFrameSpan,
  HtmlProgram,
  HtmlVideoSource,
  HtmlVisualDependency,
  PictureTemporalSemantics,
  PictureWorkingSpace,
} from "./types.js";

type HtmlPictureGraphNodeBase = {
  readonly spans: readonly HtmlFrameSpan[];
  readonly reference: HtmlPictureRect;
};

export type HtmlPictureGraphNode =
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "box";
      readonly children: readonly string[];
      readonly clip?: boolean;
      readonly offset?: readonly [number, number];
      readonly scale?: number;
      readonly matrix?: readonly number[];
      readonly blendMode?: HtmlPictureBlendMode;
      readonly opacity?: number;
      readonly isolate?: boolean;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "crop";
      readonly input: string;
      readonly rect: HtmlPictureRect;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "remap";
      readonly input: string;
      readonly matrix: readonly number[];
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "alpha-mix";
      readonly content?: string;
      readonly effect: string;
      readonly matte: string;
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "blur";
      readonly input: string;
      readonly blur: HtmlPictureBlurProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "border";
      readonly input: string;
      readonly border: HtmlPictureBorderProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "shadow";
      readonly input: string;
      readonly shadow: HtmlPictureShadowProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "dissolve";
      readonly outgoing: string;
      readonly incoming: string;
      readonly dissolve: HtmlPictureDissolveProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "path-mask";
      readonly pathMask: HtmlPicturePathMaskProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "rgb-transfer";
      readonly input: string;
      readonly transfer: HtmlRgbTransfer;
      readonly builtinEvaluator?: PictureBuiltinEvaluatorId;
      readonly evaluate?: string;
      readonly data?: unknown;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "spatial";
      readonly input: string;
      readonly spatial: HtmlPictureSpatialProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "color-space-convert";
      readonly input: string;
      readonly direction: "srgb-to-linear" | "linear-to-srgb";
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "temporal";
      readonly input: string;
      readonly temporal: HtmlPictureTemporalProgram;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "shader";
      readonly inputs: Readonly<Record<string, string>>;
      readonly shader: HtmlPictureShaderProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
      readonly sourceTime?: HtmlTimeMap;
      readonly dependencies?: readonly HtmlVisualDependency[];
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "space-3d";
      readonly inputs: Readonly<Record<string, string>>;
      readonly space3d: HtmlPictureSpace3dProgram;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "canvas";
      readonly program: HtmlCanvasVisual;
      readonly inputs?: Readonly<Record<string, string>>;
      readonly controls?: Readonly<Record<string, HtmlTimeMap>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
      /** Continuous programme-to-source time relation for source visuals. */
      readonly sourceTime?: HtmlTimeMap;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "image";
      readonly resource: MediaResource;
      readonly picture: PictureInterpretation;
    })
  | (HtmlPictureGraphNodeBase & {
      readonly kind: "video";
      readonly assetPath?: string;
      readonly resource: MediaResource;
      readonly streamIndex: number;
      readonly presentationStart: ExactTemporalValue;
      readonly interpretation: HtmlVideoSource["interpretation"];
      readonly sourceFrames: HtmlVideoSource["sourceFrames"];
      readonly reconstruction?: HtmlPictureReconstruction;
    });

export function htmlPictureGraphNodeChildren(node: HtmlPictureGraphNode): readonly string[] {
  switch (node.kind) {
    case "box": return node.children;
    case "crop":
    case "remap":
    case "blur":
    case "border":
    case "shadow":
    case "rgb-transfer":
    case "spatial":
    case "color-space-convert":
    case "temporal": return [node.input];
    case "dissolve": return [node.outgoing, node.incoming];
    case "alpha-mix": return node.content === undefined ? [node.effect, node.matte] : [node.content, node.effect, node.matte];
    case "shader":
    case "space-3d": return Object.values(node.inputs);
    case "canvas": return node.inputs === undefined ? [] : Object.values(node.inputs);
    default: return [];
  }
}

export type HtmlPictureProgramInput = {
  /** Compositor nodes that must stay independently addressable for interactive live overrides. */
  readonly retainedNodes?: ReadonlySet<string>;
  readonly id: string;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly frameCount: number;
  /** Logical output frames represented by this compact batch, in observed order. */
  readonly outputFrames?: readonly number[];
  /** Duration of the logical output clock, independent of this batch's sample count. */
  readonly outputFrameCount?: number;
  /** Optional non-zero programme start time when compiling a sub-range. */
  readonly origin?: ExactTemporalValue;
  /** Optional explicit working color space & surface precision (defaults to sRGB uint8). */
  readonly workingSpace?: PictureWorkingSpace;
  readonly canvas: HtmlCanvas;
  readonly root: string;
  readonly nodes: Readonly<Record<string, HtmlPictureGraphNode>>;
};

export type HtmlPictureSegment = {
  /** Inclusive start frame in this batch's local frame index. */
  readonly startFrame: number;
  /** Exclusive end frame in this batch's local frame index. */
  readonly endFrameExclusive: number;
  /** Frame-rate-independent deterministic signature of the active subtree and parameters in this segment. */
  readonly signature: string;
  /** Authoritative temporal execution class across all active nodes in this segment. */
  readonly temporal: PictureNodeTemporalMode;
};

/** Structured Worker-loadable font face descriptor (`new FontFace(family, url, descriptors)`). */
export type HtmlPictureFontFace = {
  readonly id: string;
  readonly family: string;
  readonly url: string;
  readonly weight?: string;
  readonly style?: string;
  readonly unicodeRange?: string;
};

export type HtmlPictureDocument = {
  readonly spans: Readonly<Record<string, readonly HtmlFrameSpan[]>>;
  readonly fonts: readonly HtmlPictureFontFace[];
  readonly compositor: PictureCompositorDocument;
  readonly workingSpace: PictureWorkingSpace | null;
  readonly segments?: readonly HtmlPictureSegment[];
  readonly entries: readonly {
    readonly id: string;
    readonly sourceTime?: number;
    readonly controls?: Readonly<Record<string, number>>;
    readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    readonly data?: unknown;
    readonly reference?: HtmlPictureRect;
    readonly outset?: HtmlPictureOutset;
    readonly prepare?: number;
    readonly setup: number;
    readonly temporal?: PictureTemporalSemantics;
    readonly resources: Readonly<Record<string, string>>;
  }[];
  readonly setups: readonly string[];
  readonly timeMaps: readonly HtmlTimeMap[];
  /** Non-zero programme start time when compiling a sub-range, or `null` at zero origin. */
  readonly origin: ExactTemporalValue | null;
  readonly outputFrames: readonly number[] | null;
  readonly outputFrameCount: number;
  readonly transfers: readonly (Omit<HtmlRgbTransfer, "lut"> & { readonly lut?: { readonly table: number; readonly amount: number } | undefined })[];
  readonly lutTables: readonly ReturnType<typeof packHtmlLut3d>[];
};

function exactTimeSec(value: ExactTemporalValue): number {
  return Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;
}

/** Frame-rate-independent motion fingerprint (slope + intercept) for a sampled video frame series across [start, end). */
function videoMotionFingerprint(
  startFrame: number,
  endFrameExclusive: number,
  frameRate: { readonly numerator: number; readonly denominator: number },
  outputFrames: readonly number[] | null,
  readAt: (frame: number) => ExactTemporalValue | null | undefined,
): { readonly constant: boolean; readonly key: unknown } {
  const progSec = (frame: number) => (outputFrames === null ? frame : outputFrames[frame]!) * frameRate.denominator / frameRate.numerator;
  const first = readAt(startFrame);
  if (first == null) {
    for (let f = startFrame + 1; f < endFrameExclusive; f++) {
      if (readAt(f) != null) return { constant: false, key: ["partial-null", f] };
    }
    return { constant: true, key: null };
  }
  const s0 = exactTimeSec(first);
  const t0 = progSec(startFrame);
  const lastFrame = endFrameExclusive - 1;
  if (lastFrame <= startFrame) return { constant: true, key: ["const", Math.round(s0 * 1e4)] };
  const last = readAt(lastFrame);
  if (last == null) return { constant: false, key: ["partial", Math.round(s0 * 1e4)] };
  const s1 = exactTimeSec(last);
  const t1 = progSec(lastFrame);
  const dt = t1 - t0;
  const slope = dt > 1e-9 ? (s1 - s0) / dt : 0;
  const intercept = s0 - slope * t0;
  let constant = Math.abs(s1 - s0) <= 1e-6;
  let linear = true;
  if (constant) {
    for (let f = startFrame + 1; f < lastFrame; f++) {
      const v = readAt(f);
      if (v == null || Math.abs(exactTimeSec(v) - s0) > 1e-6) {
        constant = false;
        linear = false;
        break;
      }
    }
  } else {
    const midFrame = (startFrame + lastFrame) >> 1;
    if (midFrame > startFrame && midFrame < lastFrame) {
      const mid = readAt(midFrame);
      if (mid == null) { linear = false; }
      else {
        const sm = exactTimeSec(mid);
        const expected = intercept + slope * progSec(midFrame);
        if (Math.abs(sm - expected) > 1e-3) linear = false;
      }
    }
  }
  if (constant) return { constant: true, key: ["const", Math.round(s0 * 1e4)] };
  if (linear) return { constant: false, key: ["affine", Math.round(slope * 1e5), Math.round(intercept * 1e4)] };
  const samples: number[] = [];
  const step = Math.max(1, Math.floor((lastFrame - startFrame) / 8));
  for (let f = startFrame; f <= lastFrame; f += step) {
    const v = readAt(f);
    samples.push(v == null ? -1 : Math.round(exactTimeSec(v) * 1e4));
  }
  return { constant: false, key: ["curve", samples] };
}

/** Partition a PictureProgram into frame-rate-independent continuous Segments with deterministic active-subtree signatures. */
export function computeHtmlPictureSegments(input: {
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly frameCount: number;
  readonly canvas: HtmlCanvas;
  readonly document: Omit<HtmlPictureDocument, "segments">;
  readonly artifacts: readonly HtmlArtifact[];
  readonly videoSources: readonly HtmlVideoSource[];
}): readonly HtmlPictureSegment[] {
  const { frameRate, frameCount, canvas, document: doc, artifacts, videoSources } = input;
  const cutSet = new Set<number>([0, frameCount]);
  for (const nodeSpans of Object.values(doc.spans)) {
    for (const span of nodeSpans) {
      if (span.startFrame > 0 && span.startFrame < frameCount) cutSet.add(span.startFrame);
      if (span.endFrameExclusive > 0 && span.endFrameExclusive < frameCount) cutSet.add(span.endFrameExclusive);
    }
  }
  const cuts = [...cutSet].sort((a, b) => a - b);
  const artifactByUrl = new Map(artifacts.map(a => [
    htmlArtifactUrl(a.id),
    { address: a.resource.address, mediaType: a.resource.mediaType, size: a.resource.size, ...(a.kind === "picture" ? { picture: a.picture } : {}) },
  ] as const));
  const videoById = new Map(videoSources.map(v => [v.id, v] as const));
  const entryById = new Map(doc.entries.map(e => [e.id, e] as const));
  const lutHashes = doc.lutTables.map(hashLutTable);
  const sharedFonts = doc.fonts.map(font => [
    font.family,
    artifactByUrl.get(font.url) ?? font.url,
    font.weight ?? "normal",
    font.style ?? "normal",
    font.unicodeRange ?? null,
  ]);

  const isActiveAt = (nodeId: string, frame: number): boolean => {
    const s = doc.spans[nodeId];
    return s !== undefined && s.some(span => frame >= span.startFrame && frame < span.endFrameExclusive);
  };
  const originRat = doc.origin === null ? rational(0n) : exactTemporalRational(doc.origin);
  const dtRat = rational(BigInt(frameRate.denominator), BigInt(frameRate.numerator));
  const progRat = (pf: number) => addRational(originRat, multiplyRational(rational(BigInt(pf)), dtRat));

  const segments: HtmlPictureSegment[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const startFrame = cuts[i]!;
    const endFrameExclusive = cuts[i + 1]!;
    if (endFrameExclusive <= startFrame) continue;
    const pfStart = doc.outputFrames === null ? startFrame : doc.outputFrames[startFrame]!;
    const pfEnd = doc.outputFrames === null ? endFrameExclusive : doc.outputFrames[endFrameExclusive - 1]! + 1;
    const segStart = progRat(pfStart);
    const segEnd = progRat(pfEnd);
    const timeMapMotion = (index: number) => {
      const map = doc.timeMaps[index];
      return map === undefined ? { constant: true, key: null } : analyzeHtmlTimeMapRange(map, segStart, segEnd);
    };
    const controlMapKeys = (controls?: Readonly<Record<string, number>>) => controls === undefined ? undefined
      : Object.fromEntries(Object.entries(controls).map(([k, idx]) => [k, timeMapMotion(idx).key]));
    let temporal: PictureNodeTemporalMode = "static";
    const activeParts: unknown[] = [];
    const visited = new Set<string>();

    const visit = (nodeId: string): void => {
      if (!isActiveAt(nodeId, startFrame)) return;
      const node = doc.compositor.nodes[nodeId];
      if (node === undefined) return;
      if (visited.has(nodeId)) {
        activeParts.push(["dag-ref", nodeId]);
        return;
      }
      visited.add(nodeId);
      const entry = entryById.get(nodeId);
      let extraTiming: unknown;
      if (node.kind === "video") {
        const src = videoById.get(node.sourceId);
        const motion = src === undefined ? { constant: true, key: null }
          : videoMotionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => src.sourceFrames[f]?.position);
        temporal = joinPictureTemporalMode(temporal, motion.constant ? "static" : "pure");
      } else if (node.kind === "canvas-leaf") {
        let nodeTemporal: PictureNodeTemporalMode = node.contract.temporal;
        let motionKey: unknown = null;
        if (nodeTemporal === "static") {
          motionKey = "static";
        } else if (nodeTemporal !== "sequential") {
          const hasAnimated = node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0;
          const hasControls = node.controls !== undefined && Object.keys(node.controls).length > 0;
          const hasInputs = node.inputs !== undefined && Object.keys(node.inputs).length > 0;
          if (entry?.sourceTime !== undefined) {
            const motion = timeMapMotion(entry.sourceTime);
            motionKey = motion.key;
            if (!hasAnimated && !hasControls && !hasInputs && motion.constant) {
              nodeTemporal = "static";
            }
          } else {
            motionKey = "programme";
          }
        } else {
          motionKey = entry?.sourceTime === undefined ? "programme" : timeMapMotion(entry.sourceTime).key;
        }
        temporal = joinPictureTemporalMode(temporal, nodeTemporal);
        extraTiming = [motionKey, controlMapKeys(node.controls)];
      } else {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const nodeControls = "controls" in node ? controlMapKeys(node.controls) : undefined;
        const shaderMotion = node.kind === "shader" && node.sourceTime !== undefined
          ? timeMapMotion(node.sourceTime).key
          : undefined;
        if (nodeControls !== undefined || shaderMotion !== undefined) {
          extraTiming = shaderMotion === undefined ? nodeControls : [nodeControls, shaderMotion];
        }
      }
      activeParts.push(canonicalCompositorNodePayload(nodeId, node, {
        includeNodeId: true,
        artifactByUrl,
        evaluators: doc.compositor.evaluators,
        shaders: doc.compositor.shaders,
        transfers: doc.transfers,
        lutHashes,
        setups: doc.setups,
        ...(entry === undefined ? {} : { entry }),
        videoPayload: vNode => {
          const src = videoById.get(vNode.sourceId);
          const motion = src === undefined ? { constant: true, key: null }
            : videoMotionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => src.sourceFrames[f]?.position);
          return [
            src?.assetPath ?? src?.resource.address, src?.streamIndex, src?.presentationStart,
            src?.interpretation, src?.reconstruction, motion.key,
          ];
        },
        temporalShutterValue: tNode => Math.round((tNode.shutter * frameRate.denominator / frameRate.numerator) * 1e5),
        ...(extraTiming === undefined ? {} : { extraTiming }),
      }));
      for (const childId of compositorChildIds(node)) visit(childId);
    };

    visit(doc.compositor.root);
    const workingSpaceKey = doc.workingSpace ?? null;
    const signature = "seg-" + hash128(JSON.stringify([canvas.width, canvas.height, canvas.background, workingSpaceKey, sharedFonts, activeParts]));
    const prev = segments.at(-1);
    if (prev !== undefined && prev.endFrameExclusive === startFrame && prev.signature === signature && prev.temporal === temporal) {
      segments[segments.length - 1] = { ...prev, endFrameExclusive };
    } else {
      segments.push({ startFrame, endFrameExclusive, signature, temporal });
    }
  }
  return segments;
}

/** Stable bounded execution address; duplicate addresses are rejected while building the node table. */
export function htmlPictureElementId(id: string): string {
  return "picture-" + hash128(id);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function mergeSpans(values: readonly HtmlFrameSpan[]): HtmlFrameSpan[] {
  const result: { startFrame: number; endFrameExclusive: number }[] = [];
  for (const span of [...values].sort((left, right) => left.startFrame - right.startFrame
    || left.endFrameExclusive - right.endFrameExclusive)) {
    const previous = result.at(-1);
    if (previous !== undefined && span.startFrame <= previous.endFrameExclusive) {
      previous.endFrameExclusive = Math.max(previous.endFrameExclusive, span.endFrameExclusive);
    } else result.push({ ...span });
  }
  return result;
}

type ArtifactPlan = {
  readonly resource: MediaResource;
  picture?: PictureInterpretation;
  readonly spans: HtmlFrameSpan[];
};

function resourceKey(value: MediaResource): string {
  return `${value.address}\u0000${value.mediaType}\u0000${value.size ?? ""}`;
}

function fontDescriptor(
  dependency: Extract<HtmlVisualDependency, { readonly kind: "font" }>,
  url: string,
): HtmlPictureFontFace {
  const key = JSON.stringify([dependency.family, url, dependency.weight ?? "normal", dependency.style ?? "normal", dependency.unicodeRange ?? null]);
  return {
    id: htmlPictureElementId(key),
    family: dependency.family,
    url,
    ...(dependency.weight === undefined ? {} : { weight: dependency.weight }),
    ...(dependency.style === undefined ? {} : { style: dependency.style }),
    ...(dependency.unicodeRange === undefined ? {} : { unicodeRange: dependency.unicodeRange }),
  };
}

function assertPictureRect(rect: HtmlPictureRect, label: string): void {
  if (rect === null || typeof rect !== "object"
    || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    || rect.width <= 0 || rect.height <= 0) {
    throw new Error(`${label} requires finite positive extents.`);
  }
}

function assertMatrix16(matrix: readonly number[], label: string): void {
  if (!Array.isArray(matrix) || matrix.length !== 16 || !matrix.every(Number.isFinite)) {
    throw new Error(`${label} requires 16 finite column-major coefficients.`);
  }
}

function collectArtifacts(root: string, graphNodes: Readonly<Record<string, HtmlPictureGraphNode>>): {
  readonly artifacts: readonly HtmlArtifact[];
  readonly ids: ReadonlyMap<string, string>;
} {
  const plans = new Map<string, ArtifactPlan>();
  const add = (resource: MediaResource, spans: readonly HtmlFrameSpan[], picture?: PictureInterpretation): void => {
    if (spans.length === 0) return;
    const key = resourceKey(resource);
    const plan = plans.get(key) ?? { resource: structuredClone(resource), spans: [] };
    if (plan.picture !== undefined && picture !== undefined && JSON.stringify(plan.picture) !== JSON.stringify(picture)) {
      throw new Error(`HTML Picture resource ${resource.address} has conflicting interpretations.`);
    }
    if (plan.picture === undefined && picture !== undefined) plan.picture = structuredClone(picture);
    plan.spans.push(...spans.map((span) => ({ ...span })));
    plans.set(key, plan);
  };
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const node = graphNodes[id];
    if (node === undefined) return;
    if (node.kind === "shader") {
      for (const dependency of node.dependencies ?? []) {
        add(dependency.resource, node.spans, dependency.kind === "picture" ? dependency.picture : undefined);
      }
    } else if (node.kind === "canvas") {
      assertHtmlCanvasVisual(node.program);
      for (const dependency of node.program.dependencies ?? []) {
        add(dependency.resource, node.spans, dependency.kind === "picture" ? dependency.picture : undefined);
      }
    } else if (node.kind === "image") add(node.resource, node.spans, node.picture);
    else if (node.kind === "video") add(node.resource, node.spans);
    for (const cid of htmlPictureGraphNodeChildren(node)) visit(cid);
  };
  visit(root);
  const entries = [...plans.entries()].sort(([left], [right]) => left.localeCompare(right));
  const ids = new Map<string, string>();
  const artifacts = entries.map(([key, plan]): HtmlArtifact => {
    const id = `artifact-${htmlPictureElementId(key)}`;
    ids.set(key, id);
    return {
      id,
      resource: structuredClone(plan.resource),
      usage: { kind: "frames", spans: mergeSpans(plan.spans) },
      ...(plan.picture === undefined
        ? { kind: "bytes" as const }
        : { kind: "picture" as const, picture: structuredClone(plan.picture) }),
    };
  });
  return { artifacts, ids };
}

/** Compile a lowered flat Picture DAG to one stable, frame-addressed GPU compositor + Worker leaf document. */
export function compileHtmlPictureProgram(input: HtmlPictureProgramInput): HtmlProgram {
  return compileHtmlPictureProgramInternal(input, true);
}

function compileHtmlPictureProgramInternal(input: HtmlPictureProgramInput, optimize: boolean): HtmlProgram {
  assert(input.id.length > 0, "HTML Picture Programme id is empty.");
  assert(Number.isSafeInteger(input.frameRate.numerator) && input.frameRate.numerator > 0
    && Number.isSafeInteger(input.frameRate.denominator) && input.frameRate.denominator > 0,
  "HTML Picture Programme frame rate is invalid.");
  assert(Number.isSafeInteger(input.frameCount) && input.frameCount > 0
    && Number.isSafeInteger(input.canvas.width) && input.canvas.width > 0
    && Number.isSafeInteger(input.canvas.height) && input.canvas.height > 0
    && input.canvas.background.length > 0, "HTML Picture Programme output is invalid.");
  assert(input.outputFrames === undefined || (input.outputFrames.length === input.frameCount
    && input.outputFrames.every((frame, index, frames) => Number.isSafeInteger(frame) && frame >= 0
      && (index === 0 || frame > frames[index - 1]!))), "HTML Picture Programme output indices are invalid.");
  const outputFrameCount = input.outputFrameCount ?? input.frameCount;
  assert(Number.isSafeInteger(outputFrameCount) && outputFrameCount > 0
    && (input.outputFrames === undefined ? outputFrameCount === input.frameCount : input.outputFrames.every(frame => frame < outputFrameCount)),
  "HTML Picture Programme logical duration is invalid.");
  if (input.origin !== undefined) assertExactTemporalValue(input.origin, "HTML Picture Programme origin");
  assert(typeof input.root === "string" && input.root.length > 0 && input.nodes[input.root] !== undefined,
    "HTML Picture Programme root node is missing.");
  const lutTables = new Map<HtmlLut3d, number>();
  const rgbTransfers = new Map<HtmlRgbTransfer, number>();
  const validateControls = (id: string, controls?: Readonly<Record<string, HtmlTimeMap>>) => {
    for (const [name, map] of Object.entries(controls ?? {})) {
      assert(name.length > 0, `HTML Picture ${id} Control name must be non-empty.`);
      assertHtmlTimeMap(map, `HTML Picture ${id} Control ${name}`);
    }
  };
  const validated = new Set<string>();
  const visiting = new Set<string>();
  const domIdToNodeId = new Map<string, string>();
  const validate = (id: string): void => {
    assert(!visiting.has(id), `HTML Picture DAG node ${id} forms a cycle.`);
    if (validated.has(id)) return;
    const node = input.nodes[id];
    assert(node !== undefined, `HTML Picture DAG references missing node ${id}.`);
    const domId = htmlPictureElementId(id);
    const existingOwner = domIdToNodeId.get(domId);
    assert(existingOwner === undefined || existingOwner === id, `HTML Picture repeats identity ${id}.`);
    domIdToNodeId.set(domId, id);
    visiting.add(id);
    assertPictureRect(node.reference, `HTML Picture ${id} reference`);
    let previousEnd = -1;
    for (const span of node.spans) {
      assert(Number.isSafeInteger(span.startFrame) && Number.isSafeInteger(span.endFrameExclusive)
        && span.startFrame >= 0 && span.endFrameExclusive > span.startFrame
        && span.endFrameExclusive <= input.frameCount && span.startFrame >= previousEnd,
      `HTML Picture ${id} spans are invalid.`);
      previousEnd = span.endFrameExclusive;
    }
    if (node.kind === "box") {
      if (node.offset !== undefined) {
        assert(node.offset.length === 2 && Number.isFinite(node.offset[0]) && Number.isFinite(node.offset[1]),
          `HTML Picture ${id} offset is invalid.`);
      }
      if (node.scale !== undefined) assert(Number.isFinite(node.scale), `HTML Picture ${id} scale is invalid.`);
      if (node.matrix !== undefined) assertMatrix16(node.matrix, `HTML Picture ${id} matrix`);
      node.children.forEach(validate);
    } else if (node.kind === "crop") {
      assertPictureRect(node.rect, `HTML Picture ${id} crop`);
      validate(node.input);
    } else if (node.kind === "remap") {
      assertMatrix16(node.matrix, `HTML Picture ${id} remap`);
      validate(node.input);
    } else if (node.kind === "alpha-mix") {
      if (node.content !== undefined) validate(node.content);
      validate(node.effect);
      validate(node.matte);
      assertHtmlPictureAnimatedParams(node.animatedParams, `HTML Picture ${id} animatedParams`);
      validateControls(id, node.controls);
    } else if (node.kind === "rgb-transfer") {
      validate(node.input);
      const { transfer, evaluate, controls, animatedParams } = node;
      assertHtmlRgbTransfer(transfer);
      if (evaluate !== undefined && (typeof evaluate !== "string" || evaluate.trim().length === 0)) {
        throw new Error(`HTML Picture ${id} rgb-transfer evaluator must be a non-empty string.`);
      }
      assertHtmlPictureAnimatedParams(animatedParams, `HTML Picture ${id} animatedParams`);
      validateControls(id, controls);
      const table = transfer.lut?.table;
      if (table !== undefined && !lutTables.has(table)) {
        assertHtmlLut3d(table);
        lutTables.set(table, lutTables.size);
      }
      if (!rgbTransfers.has(transfer)) rgbTransfers.set(transfer, rgbTransfers.size);
    } else if (node.kind === "path-mask") {
      assertHtmlPicturePathMaskProgram(node.pathMask, `HTML Picture ${id} path-mask`);
      validateControls(id, node.controls);
    } else if (node.kind === "color-space-convert") {
      assert(node.direction === "srgb-to-linear" || node.direction === "linear-to-srgb",
        `HTML Picture ${id} color-space-convert direction is invalid.`);
      validate(node.input);
    } else if (node.kind === "spatial") {
      assertHtmlPictureSpatialProgram(node.spatial);
      validate(node.input);
      validateControls(id, node.controls);
    } else if (node.kind === "temporal") {
      assertHtmlPictureTemporalProgram(node.temporal);
      validate(node.input);
    } else if (node.kind === "blur") {
      assertHtmlPictureBlurProgram(node.blur, `HTML Picture ${id} blur`);
      validate(node.input);
      validateControls(id, node.controls);
    } else if (node.kind === "border") {
      assertHtmlPictureBorderProgram(node.border, `HTML Picture ${id} border`);
      validate(node.input);
      validateControls(id, node.controls);
    } else if (node.kind === "shadow") {
      assertHtmlPictureShadowProgram(node.shadow, `HTML Picture ${id} shadow`);
      validate(node.input);
      validateControls(id, node.controls);
    } else if (node.kind === "dissolve") {
      assertHtmlPictureDissolveProgram(node.dissolve, `HTML Picture ${id} dissolve`);
      validate(node.outgoing);
      validate(node.incoming);
      validateControls(id, node.controls);
    } else if (node.kind === "shader") {
      assertHtmlPictureShaderProgram(node.shader);
      Object.values(node.inputs).forEach(validate);
      if (node.sourceTime !== undefined) assertHtmlTimeMap(node.sourceTime, `HTML Picture ${id} sourceTime`);
      validateControls(id, node.controls);
    } else if (node.kind === "space-3d") {
      assertHtmlPictureSpace3dProgram(node.space3d, `HTML Picture ${id} space-3d`);
      Object.values(node.inputs).forEach(validate);
      validateControls(id, node.controls);
    } else if (node.kind === "canvas") {
      assertHtmlCanvasVisual(node.program);
      assertHtmlPictureAnimatedParams(node.animatedParams, `HTML Picture ${id} animatedParams`);
      if (node.inputs !== undefined) Object.values(node.inputs).forEach(validate);
      if (node.sourceTime !== undefined) assertHtmlTimeMap(node.sourceTime, `HTML Picture ${id} sourceTime`);
      validateControls(id, node.controls);
    } else if (node.kind === "video") {
      assert(Number.isSafeInteger(node.streamIndex) && node.streamIndex >= 0
        && node.sourceFrames.length === input.frameCount,
      `HTML Picture ${id} video sampling plan is invalid.`);
    }
    visiting.delete(id);
    validated.add(id);
  };
  validate(input.root);
  const hasEntries = (value: Readonly<Record<string, unknown>> | undefined): boolean =>
    value !== undefined && Object.keys(value).length > 0;
  const videoHasVaryingSamples = (frames: HtmlVideoSource["sourceFrames"]): boolean => {
    let firstSec: number | undefined;
    for (const sample of frames) {
      if (sample === null) continue;
      const t = exactTimeSec(sample.position);
      if (firstSec === undefined) firstSec = t;
      else if (Math.abs(t - firstSec) > 1e-6) return true;
    }
    return false;
  };
  const { artifacts, ids } = collectArtifacts(input.root, input.nodes);
  const artifactIdFor = (resource: MediaResource): string => {
    const id = ids.get(resourceKey(resource));
    assert(id !== undefined, `HTML Picture Programme references undeclared resource ${resource.address}.`);
    return id;
  };
  const artifactUrl = (resource: MediaResource): string => htmlArtifactUrl(artifactIdFor(resource));
  const videoSources: HtmlVideoSource[] = [];
  const setups = new Map<string, number>();
  const shaders = new Map<string, number>();
  const evaluators = new Map<string, number>();
  const timeMaps = new Map<string, number>();
  const intern = (table: Map<string, number>, value: string): number => {
    const existing = table.get(value);
    if (existing !== undefined) return existing;
    const index = table.size;
    table.set(value, index);
    return index;
  };
  const internTimeMap = (map: HtmlTimeMap | undefined): number | undefined =>
    map === undefined ? undefined : intern(timeMaps, JSON.stringify(map));
  const internControls = (controls?: Readonly<Record<string, HtmlTimeMap>>) => {
    if (controls === undefined) return undefined;
    const entries = Object.entries(controls);
    if (entries.length === 0) return undefined;
    return Object.fromEntries(entries.map(([name, map]) => [name, intern(timeMaps, JSON.stringify(map))]));
  };
  const programs: {
    readonly id: string;
    readonly sourceTime?: number;
    readonly controls?: Readonly<Record<string, number>>;
    readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    readonly data?: unknown;
    readonly reference?: HtmlPictureRect;
    readonly outset?: HtmlPictureOutset;
    readonly prepare?: number;
    readonly setup: number;
    readonly temporal?: PictureTemporalSemantics;
    readonly resources: Readonly<Record<string, string>>;
  }[] = [];
  const spans: Record<string, readonly HtmlFrameSpan[]> = Object.create(null);
  const compositorNodes: Record<string, PictureCompositorNode> = Object.create(null);
  const fontFaces = new Map<string, HtmlPictureFontFace>();
  const renderedIds = new Set<string>();
  const render = (id: string): void => {
    if (renderedIds.has(id)) return;
    renderedIds.add(id);
    const node = input.nodes[id]!;
    const domId = htmlPictureElementId(id);
    const reference = node.reference;
    const nodeSpans = node.spans.map((span) => ({ startFrame: span.startFrame, endFrameExclusive: span.endFrameExclusive }));
    spans[domId] = nodeSpans;
    if (nodeSpans.length === 0) {
      compositorNodes[domId] = { kind: "box", children: [], reference, contract: { temporal: "static" } };
      return;
    }
    if (node.kind === "box") {
      for (const cid of node.children) render(cid);
      compositorNodes[domId] = {
        kind: "box",
        children: node.children.map(htmlPictureElementId),
        reference,
        contract: { temporal: "static" },
        ...(node.clip ? { clip: true } : {}),
        ...(node.offset !== undefined ? { offset: node.offset } : {}),
        ...(node.scale !== undefined ? { scale: node.scale } : {}),
        ...(node.matrix !== undefined ? { matrix: node.matrix } : {}),
        ...(node.blendMode !== undefined ? { blendMode: node.blendMode } : {}),
        ...(node.opacity !== undefined ? { opacity: node.opacity } : {}),
        ...(node.isolate ? { isolate: true } : {}),
      };
      return;
    }
    if (node.kind === "crop") {
      render(node.input);
      compositorNodes[domId] = {
        kind: "crop",
        input: htmlPictureElementId(node.input),
        rect: node.rect,
        reference,
        contract: { temporal: "static" },
      };
      return;
    }
    if (node.kind === "remap") {
      render(node.input);
      compositorNodes[domId] = {
        kind: "remap",
        input: htmlPictureElementId(node.input),
        matrix: node.matrix,
        reference,
        contract: { temporal: "static" },
      };
      return;
    }
    if (node.kind === "alpha-mix") {
      if (node.content !== undefined) render(node.content);
      render(node.effect);
      render(node.matte);
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode = hasEntries(node.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "alpha-mix",
        ...(node.content !== undefined ? { content: htmlPictureElementId(node.content) } : {}),
        effect: htmlPictureElementId(node.effect),
        matte: htmlPictureElementId(node.matte),
        ...(node.mode !== undefined ? { mode: node.mode } : {}),
        ...(node.invert ? { invert: true } : {}),
        ...(node.feather !== undefined ? { feather: node.feather } : {}),
        ...(node.featherParam !== undefined ? { featherParam: node.featherParam } : {}),
        ...(node.opacity !== undefined ? { opacity: node.opacity } : {}),
        ...(node.opacityParam !== undefined ? { opacityParam: node.opacityParam } : {}),
        ...(node.opacityScale !== undefined ? { opacityScale: node.opacityScale } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.animatedParams !== undefined ? { animatedParams: node.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "blur") {
      render(node.input);
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode = hasEntries(node.blur.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "blur",
        input: htmlPictureElementId(node.input),
        radius: node.blur.radius,
        ...(node.blur.radiusParam !== undefined ? { radiusParam: node.blur.radiusParam } : {}),
        ...(node.blur.outset !== undefined ? { outset: node.blur.outset } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.blur.animatedParams !== undefined ? { animatedParams: node.blur.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "border") {
      render(node.input);
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode = hasEntries(node.border.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "border",
        input: htmlPictureElementId(node.input),
        color: node.border.color,
        ...(node.border.colorParam !== undefined ? { colorParam: node.border.colorParam } : {}),
        width: node.border.width,
        ...(node.border.widthParam !== undefined ? { widthParam: node.border.widthParam } : {}),
        ...(node.border.fitToInput ? { fitToInput: true } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.border.animatedParams !== undefined ? { animatedParams: node.border.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "shadow") {
      render(node.input);
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode = hasEntries(node.shadow.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "shadow",
        input: htmlPictureElementId(node.input),
        color: node.shadow.color,
        ...(node.shadow.colorParam !== undefined ? { colorParam: node.shadow.colorParam } : {}),
        opacity: node.shadow.opacity,
        ...(node.shadow.opacityParam !== undefined ? { opacityParam: node.shadow.opacityParam } : {}),
        ...(node.shadow.opacityScale !== undefined ? { opacityScale: node.shadow.opacityScale } : {}),
        offset: node.shadow.offset,
        ...(node.shadow.offsetParam !== undefined ? { offsetParam: node.shadow.offsetParam } : {}),
        ...(node.shadow.offsetXParam !== undefined ? { offsetXParam: node.shadow.offsetXParam } : {}),
        ...(node.shadow.offsetYParam !== undefined ? { offsetYParam: node.shadow.offsetYParam } : {}),
        blur: node.shadow.blur,
        ...(node.shadow.blurParam !== undefined ? { blurParam: node.shadow.blurParam } : {}),
        ...(node.shadow.outset !== undefined ? { outset: node.shadow.outset } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.shadow.animatedParams !== undefined ? { animatedParams: node.shadow.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "dissolve") {
      render(node.outgoing);
      render(node.incoming);
      const controls = internControls(node.controls);
      const d = node.dissolve;
      const isStaticMix = d.progress !== undefined && d.progressParam === undefined && !hasEntries(d.animatedParams);
      compositorNodes[domId] = {
        kind: "dissolve",
        outgoing: htmlPictureElementId(node.outgoing),
        incoming: htmlPictureElementId(node.incoming),
        ...(d.easing !== undefined ? { easing: d.easing } : {}),
        ...(d.durationSeconds !== undefined ? { durationSeconds: d.durationSeconds } : {}),
        ...(d.progressControl !== undefined ? { progressControl: d.progressControl } : {}),
        ...(d.progress !== undefined ? { progress: d.progress } : {}),
        ...(d.progressParam !== undefined ? { progressParam: d.progressParam } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(d.animatedParams !== undefined ? { animatedParams: d.animatedParams } : {}),
        reference,
        contract: { temporal: isStaticMix ? "static" : "pure" },
      };
      return;
    }
    if (node.kind === "path-mask") {
      const pm = node.pathMask;
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode = hasEntries(pm.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "path-mask",
        shapes: pm.shapes,
        ...(pm.expansion !== undefined ? { expansion: pm.expansion } : {}),
        ...(pm.expansionParam !== undefined ? { expansionParam: pm.expansionParam } : {}),
        ...(pm.feather !== undefined ? { feather: pm.feather } : {}),
        ...(pm.featherParam !== undefined ? { featherParam: pm.featherParam } : {}),
        ...(pm.opacity !== undefined ? { opacity: pm.opacity } : {}),
        ...(pm.opacityParam !== undefined ? { opacityParam: pm.opacityParam } : {}),
        ...(pm.opacityScale !== undefined ? { opacityScale: pm.opacityScale } : {}),
        ...(pm.outset !== undefined ? { outset: pm.outset } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(pm.animatedParams !== undefined ? { animatedParams: pm.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "rgb-transfer") {
      render(node.input);
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode =
        node.builtinEvaluator !== undefined || node.evaluate !== undefined || hasEntries(node.animatedParams) || (node.transfer.detail?.grain ?? 0) > 0
          ? "pure"
          : "static";
      compositorNodes[domId] = {
        kind: "rgb-transfer",
        input: htmlPictureElementId(node.input),
        transfer: rgbTransfers.get(node.transfer)!,
        ...(node.builtinEvaluator !== undefined ? { builtinEvaluator: node.builtinEvaluator } : {}),
        ...(node.evaluate !== undefined ? { evaluate: intern(evaluators, node.evaluate) } : {}),
        ...(node.data !== undefined ? { data: node.data } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.animatedParams !== undefined ? { animatedParams: node.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "color-space-convert") {
      render(node.input);
      compositorNodes[domId] = {
        kind: "color-space-convert",
        input: htmlPictureElementId(node.input),
        direction: node.direction,
        reference,
        contract: { temporal: "static" },
      };
      return;
    }
    if (node.kind === "spatial") {
      render(node.input);
      const controls = internControls(node.controls);
      const temporal: PictureNodeTemporalMode =
        node.spatial.builtinEvaluator !== undefined || node.spatial.evaluate !== undefined || hasEntries(node.spatial.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "spatial",
        input: htmlPictureElementId(node.input),
        ...(node.spatial.state !== undefined ? { state: node.spatial.state } : {}),
        ...(node.spatial.builtinEvaluator !== undefined ? { builtinEvaluator: node.spatial.builtinEvaluator } : {}),
        ...(node.spatial.evaluate !== undefined ? { evaluate: intern(evaluators, node.spatial.evaluate) } : {}),
        ...(node.spatial.data !== undefined ? { data: node.spatial.data } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.spatial.animatedParams !== undefined ? { animatedParams: node.spatial.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "temporal") {
      render(node.input);
      const isShutter = node.temporal.semantics === "shutter";
      compositorNodes[domId] = {
        kind: "temporal",
        input: htmlPictureElementId(node.input),
        samples: node.temporal.samples,
        shutter: node.temporal.shutter,
        ...(node.temporal.shutterRatio !== undefined ? { shutterRatio: node.temporal.shutterRatio } : {}),
        ...(node.temporal.semantics !== undefined ? { semantics: node.temporal.semantics } : {}),
        ...(node.temporal.anchor !== undefined ? { anchor: node.temporal.anchor } : {}),
        ...(node.temporal.weights !== undefined ? { weights: node.temporal.weights } : {}),
        ...(node.temporal.decay !== undefined ? { decay: node.temporal.decay } : {}),
        ...(node.temporal.mode !== undefined ? { mode: node.temporal.mode } : {}),
        reference,
        contract: { temporal: isShutter ? "static" : "pure" },
      };
      return;
    }
    if (node.kind === "shader") {
      for (const cid of Object.values(node.inputs)) render(cid);
      const controls = internControls(node.controls);
      const resources = node.dependencies === undefined || node.dependencies.length === 0 ? undefined
        : Object.fromEntries(node.dependencies.map(dependency => [dependency.id, artifactUrl(dependency.resource)]));
      const temporal: PictureNodeTemporalMode =
        node.shader.evaluate !== undefined
          || hasEntries(node.shader.uniformBindings)
          || hasEntries(node.shader.animatedParams)
          || shaderUsesTimeUniforms(node.shader.passes)
          ? "pure"
          : "static";
      compositorNodes[domId] = {
        kind: "shader",
        inputs: Object.fromEntries(Object.entries(node.inputs).map(([name, cid]) => [name, htmlPictureElementId(cid)])),
        passes: node.shader.passes.map(pass => ({
          id: pass.id,
          shader: intern(shaders, pass.fragment),
          inputs: pass.inputs,
          ...(pass.scale !== undefined ? { scale: pass.scale } : {}),
          ...(pass.outset !== undefined ? { outset: pass.outset } : {}),
          ...(pass.precision !== undefined ? { precision: pass.precision } : {}),
        })),
        ...(node.shader.uniforms !== undefined ? { uniforms: node.shader.uniforms } : {}),
        ...(node.shader.uniformBindings !== undefined ? { uniformBindings: node.shader.uniformBindings } : {}),
        ...(node.shader.animatedParams !== undefined ? { animatedParams: node.shader.animatedParams } : {}),
        ...(node.shader.evaluate !== undefined ? { evaluate: intern(evaluators, node.shader.evaluate) } : {}),
        ...(node.shader.data !== undefined ? { data: node.shader.data } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(node.sourceTime !== undefined ? { sourceTime: internTimeMap(node.sourceTime)! } : {}),
        ...(resources !== undefined ? { resources } : {}),
        ...(node.shader.spatial !== undefined ? { spatial: node.shader.spatial } : {}),
        ...(node.shader.precision !== undefined ? { precision: node.shader.precision } : {}),
        reference,
        contract: { temporal },
      };
      return;
    }
    if (node.kind === "space-3d") {
      for (const cid of Object.values(node.inputs)) render(cid);
      const controls = internControls(node.controls);
      compositorNodes[domId] = {
        kind: "space-3d",
        inputs: Object.fromEntries(Object.entries(node.inputs).map(([name, cid]) => [name, htmlPictureElementId(cid)])),
        surfaces: node.space3d.surfaces,
        ...(node.space3d.builtinEvaluator !== undefined ? { builtinEvaluator: node.space3d.builtinEvaluator } : {}),
        ...(node.space3d.evaluate !== undefined ? { evaluate: intern(evaluators, node.space3d.evaluate) } : {}),
        ...(node.space3d.data !== undefined ? { data: node.space3d.data } : {}),
        ...(node.space3d.animatedParams !== undefined ? { animatedParams: node.space3d.animatedParams } : {}),
        ...(controls !== undefined ? { controls } : {}),
        reference,
        contract: { temporal: "pure" },
      };
      return;
    }
    if (node.kind === "canvas") {
      const childInputs = node.inputs === undefined ? [] : Object.entries(node.inputs);
      for (const [, cid] of childInputs) render(cid);
      const controls = internControls(node.controls);
      const resources = Object.fromEntries((node.program.dependencies ?? []).map((dependency) =>
        [dependency.id, artifactUrl(dependency.resource)]));
      for (const dependency of node.program.dependencies ?? []) if (dependency.kind === "font") {
        const face = fontDescriptor(dependency, artifactUrl(dependency.resource));
        fontFaces.set(face.id, face);
      }
      programs.push({
        id: domId,
        reference,
        ...(node.program.outset === undefined ? {} : { outset: node.program.outset }),
        ...(node.sourceTime === undefined ? {} : { sourceTime: internTimeMap(node.sourceTime)! }),
        ...(controls === undefined ? {} : { controls }),
        ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        ...(node.program.data === undefined ? {} : { data: node.program.data }),
        ...(node.program.prepare === undefined ? {} : { prepare: intern(setups, node.program.prepare) }),
        setup: intern(setups, node.program.setup),
        ...(node.program.temporal === undefined ? {} : { temporal: node.program.temporal }),
        resources,
      });
      const canvasTemporal: PictureNodeTemporalMode =
        node.program.temporal?.mode === "sequential"
          ? "sequential"
          : (node.program.temporal?.mode === "static"
            && childInputs.length === 0
            && !hasEntries(node.animatedParams)
            && controls === undefined)
            ? "static"
            : "pure";
      const canvasContract: PictureNodeContract = {
        temporal: canvasTemporal,
        ...(node.program.prepare !== undefined ? { asyncPrepare: true } : {}),
        ...(node.program.temporal?.mode === "sequential" && node.program.temporal.checkpointable ? { checkpointable: true } : {}),
      };
      compositorNodes[domId] = {
        kind: "canvas-leaf",
        reference,
        contract: canvasContract,
        ...(childInputs.length > 0 ? {
          inputs: Object.fromEntries(childInputs.map(([name, cid]) => [name, htmlPictureElementId(cid)])),
        } : {}),
        ...(controls === undefined ? {} : { controls }),
        ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        ...(node.program.outset === undefined ? {} : { outset: node.program.outset }),
        ...(node.program.temporal === undefined ? {} : { temporal: node.program.temporal }),
      };
      return;
    }
    if (node.kind === "image") {
      const url = artifactUrl(node.resource);
      const needsImageNorm = pictureNeedsColorSpaceTransform(node.picture) || node.picture.alphaMode === "premultiplied";
      compositorNodes[domId] = {
        kind: "image",
        url,
        reference,
        contract: { temporal: "static" },
        ...(needsImageNorm ? { picture: structuredClone(node.picture) } : {}),
      };
      return;
    }
    const sourceId = `source-${domId}`;
    const artifactId = artifactIdFor(node.resource);
    videoSources.push({
      id: sourceId,
      elementId: domId,
      artifactId,
      ...(node.assetPath === undefined ? {} : { assetPath: node.assetPath }),
      resource: structuredClone(node.resource),
      streamIndex: node.streamIndex,
      presentationStart: structuredClone(node.presentationStart),
      interpretation: structuredClone(node.interpretation),
      usage: node.spans.length === 0 ? { kind: "never" } : { kind: "frames", spans: node.spans.map((span) => ({ ...span })) },
      sourceFrames: structuredClone(node.sourceFrames),
      ...(node.reconstruction === undefined ? {} : {
        reconstruction: structuredClone(node.reconstruction),
      }),
    });
    compositorNodes[domId] = {
      kind: "video",
      sourceId,
      reference,
      contract: { temporal: videoHasVaryingSamples(node.sourceFrames) ? "pure" : "static" },
    };
  };
  render(input.root);
  const rootId = htmlPictureElementId(input.root);
  const transfers = [...rgbTransfers.keys()].map(({ lut, ...stages }) => ({
    ...stages, lut: lut === undefined ? undefined : { table: lutTables.get(lut.table)!, amount: lut.amount },
  }));
  const initialTemporal = Object.values(compositorNodes).reduce<PictureNodeTemporalMode>(
    (acc, node) => joinPictureTemporalMode(acc, node.contract.temporal),
    "static",
  );
  const shaderSources = [...shaders.keys()];
  const rawCompositor: PictureCompositorDocument = {
    root: rootId,
    nodes: compositorNodes,
    shaders: shaderSources,
    shaderLayouts: shaderSources.map((src, idx) => parseWgslParamsLayout(src, `shader-${idx}`)),
    evaluators: [...evaluators.keys()],
    temporal: initialTemporal,
    ...(input.workingSpace === undefined ? {} : { workingSpace: structuredClone(input.workingSpace) }),
  };
  const allFonts = [...fontFaces.values()].sort((left, right) => left.id.localeCompare(right.id));
  const packedLutTables = [...lutTables.keys()].map(packHtmlLut3d);
  const setupList = [...setups.keys()];
  const timeMapList: readonly HtmlTimeMap[] = [...timeMaps.keys()].map(value => JSON.parse(value));
  const finalCompositor = optimize
    ? optimizePictureGraph({
        retainedNodes: input.retainedNodes,
        canvas: input.canvas,
        frameRate: input.frameRate,
        compositor: rawCompositor,
        spans,
        transfers,
        lutTables: packedLutTables,
        entries: programs,
        timeMaps: timeMapList,
        setups: setupList,
        artifacts,
        videoSources,
      })
    : rawCompositor;
  const pruned = optimize
    ? pruneDocumentToCompositor({
        compositor: finalCompositor,
        spans,
        fonts: allFonts,
        entries: programs,
        artifacts,
        videoSources,
      })
    : { spans, fonts: allFonts, entries: programs, artifacts, videoSources };
  const baseDocument: Omit<HtmlPictureDocument, "segments"> = {
    spans: pruned.spans,
    fonts: pruned.fonts,
    compositor: finalCompositor,
    workingSpace: input.workingSpace === undefined ? null : structuredClone(input.workingSpace),
    entries: pruned.entries,
    setups: setupList, timeMaps: timeMapList,
    origin: input.origin === undefined ? null : structuredClone(input.origin),
    outputFrames: input.outputFrames ?? null, outputFrameCount,
    transfers, lutTables: packedLutTables,
  };
  const segments = computeHtmlPictureSegments({
    frameRate: input.frameRate, frameCount: input.frameCount, canvas: input.canvas,
    document: baseDocument, artifacts: pruned.artifacts, videoSources: pruned.videoSources,
  });
  const docTemporal = segments.reduce<PictureNodeTemporalMode>(
    (acc, seg) => joinPictureTemporalMode(acc, seg.temporal),
    "static",
  );
  const document: HtmlPictureDocument = {
    ...baseDocument,
    compositor: { ...baseDocument.compositor, temporal: docTemporal },
    segments,
  };
  const program: HtmlProgram = {
    frameRate: structuredClone(input.frameRate), frameCount: input.frameCount,
    canvas: structuredClone(input.canvas), artifacts: pruned.artifacts, videoSources: pruned.videoSources, document,
  };
  assertHtmlProgram(program);
  return program;
}

const ARTIFACT_REF_PATTERN = /hypit-artifact:\/\/([A-Za-z][A-Za-z0-9._:-]*)/gu;

/** Prune spans, fonts, entries, video sources, and artifacts to match the optimized DAG. */
function pruneDocumentToCompositor(input: {
  readonly compositor: PictureCompositorDocument;
  readonly spans: Readonly<Record<string, readonly HtmlFrameSpan[]>>;
  readonly fonts: readonly HtmlPictureFontFace[];
  readonly entries: HtmlPictureDocument["entries"];
  readonly artifacts: readonly HtmlArtifact[];
  readonly videoSources: readonly HtmlVideoSource[];
}): {
  readonly spans: Readonly<Record<string, readonly HtmlFrameSpan[]>>;
  readonly fonts: readonly HtmlPictureFontFace[];
  readonly entries: HtmlPictureDocument["entries"];
  readonly artifacts: readonly HtmlArtifact[];
  readonly videoSources: readonly HtmlVideoSource[];
} {
  const compNodes = input.compositor.nodes;
  const liveSpans: Record<string, readonly HtmlFrameSpan[]> = Object.create(null);
  for (const [id, nodeSpans] of Object.entries(input.spans)) {
    if (compNodes[id] !== undefined) liveSpans[id] = nodeSpans;
  }
  const liveEntries = input.entries.filter(entry => compNodes[entry.id] !== undefined);
  const liveResourceUrls = new Set<string>();
  for (const entry of liveEntries) {
    for (const url of Object.values(entry.resources)) liveResourceUrls.add(url);
  }
  const liveFonts = input.fonts.filter(font => liveResourceUrls.has(font.url));
  const liveVideoIds = new Set<string>();
  for (const node of Object.values(compNodes)) {
    if (node.kind === "video") liveVideoIds.add(node.sourceId);
  }
  const liveVideoSources = input.videoSources.filter(source => liveVideoIds.has(source.id));
  const referencedArtifacts = new Set<string>([
    ...[...JSON.stringify({ fonts: liveFonts, entries: liveEntries, compositor: input.compositor }).matchAll(ARTIFACT_REF_PATTERN)].map(match => match[1]!),
    ...liveVideoSources.map(source => source.artifactId),
  ]);
  const liveArtifacts = input.artifacts.filter(artifact => referencedArtifacts.has(artifact.id));
  return {
    spans: liveSpans,
    fonts: liveFonts,
    entries: liveEntries,
    artifacts: liveArtifacts,
    videoSources: liveVideoSources,
  };
}

/** Build a minimal 1-node DAG slice with empty stubs for direct children so one record compiles standalone. */
function ownGraph(id: string, node: HtmlPictureGraphNode): Readonly<Record<string, HtmlPictureGraphNode>> {
  const nodes: Record<string, HtmlPictureGraphNode> = { [id]: node };
  for (const cid of htmlPictureGraphNodeChildren(node)) {
    if (nodes[cid] === undefined) {
      nodes[cid] = { kind: "box", spans: [], reference: node.reference, children: [] };
    }
  }
  return nodes;
}

/** A bounded, session-owned record compiler. Updates carry the changed DAG nodes, not another graph diff. */
export class HtmlPictureCompilation {
  #program: HtmlProgram;
  #rawCompositor: PictureCompositorDocument;
  #rawSpans: Readonly<Record<string, readonly HtmlFrameSpan[]>>;
  #rawFonts: readonly HtmlPictureFontFace[];
  #rawEntries: HtmlPictureDocument["entries"];
  #rawArtifacts: readonly HtmlArtifact[];
  #rawVideoSources: readonly HtmlVideoSource[];
  readonly #nodes = new Map<string, HtmlPictureGraphNode>();
  readonly #artifactOwners = new Map<string, Map<string, { readonly spans: readonly HtmlFrameSpan[]; readonly resource: MediaResource; readonly picture?: PictureInterpretation }>>();
  readonly #fontOwners = new Map<string, Set<string>>();
  readonly #transferUsers = new Map<number, Set<string>>();
  #tableCeiling: number;
  #input: HtmlPictureProgramInput;

  constructor(readonly input: HtmlPictureProgramInput, readonly maxAdditionalTables = 16) {
    assert(Number.isSafeInteger(maxAdditionalTables) && maxAdditionalTables >= 0, "HTML Picture table retention budget is invalid.");
    this.#input = input;
    const rawProgram = compileHtmlPictureProgramInternal(input, false);
    this.#rawCompositor = rawProgram.document.compositor;
    this.#rawSpans = rawProgram.document.spans;
    this.#rawFonts = rawProgram.document.fonts;
    this.#rawEntries = rawProgram.document.entries;
    this.#rawArtifacts = rawProgram.artifacts;
    this.#rawVideoSources = rawProgram.videoSources;
    const optimized = optimizePictureGraph({
      retainedNodes: input.retainedNodes,
      canvas: input.canvas,
      frameRate: input.frameRate,
      compositor: this.#rawCompositor,
      spans: this.#rawSpans,
      transfers: rawProgram.document.transfers,
      lutTables: rawProgram.document.lutTables,
      entries: this.#rawEntries,
      timeMaps: rawProgram.document.timeMaps,
      setups: rawProgram.document.setups,
      artifacts: this.#rawArtifacts,
      videoSources: this.#rawVideoSources,
    });
    const pruned = pruneDocumentToCompositor({
      compositor: optimized,
      spans: this.#rawSpans,
      fonts: this.#rawFonts,
      entries: this.#rawEntries,
      artifacts: this.#rawArtifacts,
      videoSources: this.#rawVideoSources,
    });
    const baseDoc: Omit<HtmlPictureDocument, "segments"> = {
      ...rawProgram.document,
      spans: pruned.spans,
      fonts: pruned.fonts,
      entries: pruned.entries,
      compositor: optimized,
    };
    const segments = computeHtmlPictureSegments({
      frameRate: rawProgram.frameRate, frameCount: rawProgram.frameCount, canvas: rawProgram.canvas,
      document: baseDoc, artifacts: pruned.artifacts, videoSources: pruned.videoSources,
    });
    const docTemporal = segments.reduce<PictureNodeTemporalMode>(
      (acc, seg) => joinPictureTemporalMode(acc, seg.temporal),
      "static",
    );
    this.#program = {
      ...rawProgram,
      artifacts: pruned.artifacts,
      videoSources: pruned.videoSources,
      document: { ...baseDoc, compositor: { ...optimized, temporal: docTemporal }, segments },
    };
    this.#tableCeiling = this.#program.document.transfers.length + this.#program.document.lutTables.length + maxAdditionalTables;
    const visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      const node = input.nodes[id]!;
      this.#nodes.set(id, node);
      if (node.kind === "rgb-transfer") {
        const compNode = this.#rawCompositor.nodes[htmlPictureElementId(id)];
        if (compNode?.kind === "rgb-transfer") {
          const users = this.#transferUsers.get(compNode.transfer) ?? new Set<string>();
          users.add(id);
          this.#transferUsers.set(compNode.transfer, users);
        }
      }
      this.#own(id, node, true);
      for (const cid of htmlPictureGraphNodeChildren(node)) visit(cid);
    };
    visit(input.root);
  }
  get program(): HtmlProgram { return this.#program; }

  #own(id: string, node: HtmlPictureGraphNode, add: boolean): void {
    if (node.spans.length === 0) return;
    const dependencies = node.kind === "canvas"
      ? node.program.dependencies ?? []
      : node.kind === "shader" ? node.dependencies ?? [] : [];
    const resources = node.kind === "image" || node.kind === "video"
      ? [{ resource: node.resource, ...(node.kind === "image" ? { picture: node.picture } : {}) }]
      : dependencies.map(value => ({ resource: value.resource, ...(value.kind === "picture" ? { picture: value.picture } : {}) }));
    for (const { resource, picture } of resources) {
      const artifactId = `artifact-${htmlPictureElementId(resourceKey(resource))}`;
      const owners = this.#artifactOwners.get(artifactId) ?? new Map();
      if (add) owners.set(id, { spans: node.spans, resource, ...(picture === undefined ? {} : { picture }) }); else owners.delete(id);
      this.#artifactOwners.set(artifactId, owners);
    }
    for (const dependency of dependencies) if (dependency.kind === "font") {
      const face = fontDescriptor(dependency, htmlArtifactUrl(`artifact-${htmlPictureElementId(resourceKey(dependency.resource))}`));
      const owners = this.#fontOwners.get(face.id) ?? new Set();
      if (add) owners.add(id); else owners.delete(id);
      this.#fontOwners.set(face.id, owners);
    }
  }

  update(input: HtmlPictureProgramInput, replacements: ReadonlyMap<string, HtmlPictureGraphNode>): HtmlProgram {
    const before = this.#input;
    try { const program = this.#update(input, replacements); this.#input = input; return program; }
    catch (error) { this.#reset(before); throw error; }
  }
  #update(input: HtmlPictureProgramInput, replacements: ReadonlyMap<string, HtmlPictureGraphNode>): HtmlProgram {
    const sameJson = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
    if (!sameJson(input.origin ?? null, this.#program.document.origin)) return this.#reset(input);
    if (replacements.size === 0) return this.#program;
    // Interned execution tables are compacted at a bounded maintenance boundary.
    if (this.#program.document.transfers.length + this.#program.document.lutTables.length > this.#tableCeiling) return this.#reset(input);
    const old = this.#program;
    let spans = this.#rawSpans;
    const fontMap = new Map(this.#rawFonts.map(font => [font.id, font]));
    let compositorNodes = this.#rawCompositor.nodes;
    let entries = this.#rawEntries, transfers = old.document.transfers, lutTables = old.document.lutTables;
    const artifacts = new Map(this.#rawArtifacts.map(value => [value.id, value]));
    const dirtyArtifacts = new Set<string>();
    const compiled: { id: string; node: HtmlPictureGraphNode; previous: HtmlPictureGraphNode; fragment: HtmlProgram }[] = [];
    for (const [id, node] of replacements) {
      const previous = this.#nodes.get(id);
      if (previous === node) continue;
      if (previous === undefined
        || !["box", "remap", "canvas", "rgb-transfer", "spatial", "temporal", "blur", "border", "shadow", "dissolve", "shader"].includes(node.kind)
        || previous.kind !== node.kind
        || !sameJson(htmlPictureGraphNodeChildren(previous), htmlPictureGraphNodeChildren(node))) return this.#reset(input);
      if (node.kind === "canvas" && previous.kind === "canvas"
        && (node.program.setup !== previous.program.setup
          || node.program.prepare !== previous.program.prepare
          || !sameJson(node.program.temporal, previous.program.temporal)
          || node.sourceTime !== previous.sourceTime
          || node.controls !== previous.controls
          || !sameJson(node.animatedParams, previous.animatedParams))) return this.#reset(input);
      if (node.kind === "rgb-transfer" && previous.kind === "rgb-transfer"
        && (node.builtinEvaluator !== previous.builtinEvaluator
          || node.evaluate !== previous.evaluate
          || node.controls !== previous.controls
          || !sameJson(node.animatedParams, previous.animatedParams))) return this.#reset(input);
      if (node.kind === "spatial" && previous.kind === "spatial"
        && (node.spatial.builtinEvaluator !== previous.spatial.builtinEvaluator
          || node.spatial.evaluate !== previous.spatial.evaluate
          || node.controls !== previous.controls
          || !sameJson(node.spatial.animatedParams, previous.spatial.animatedParams))) return this.#reset(input);
      if (node.kind === "path-mask" && previous.kind === "path-mask"
        && (node.controls !== previous.controls
          || !sameJson(node.pathMask, previous.pathMask))) return this.#reset(input);
      if (node.kind === "blur" && previous.kind === "blur"
        && (node.controls !== previous.controls
          || !sameJson(node.blur.animatedParams, previous.blur.animatedParams))) return this.#reset(input);
      if (node.kind === "border" && previous.kind === "border"
        && (node.controls !== previous.controls
          || !sameJson(node.border.animatedParams, previous.border.animatedParams))) return this.#reset(input);
      if (node.kind === "shadow" && previous.kind === "shadow"
        && (node.controls !== previous.controls
          || !sameJson(node.shadow.animatedParams, previous.shadow.animatedParams))) return this.#reset(input);
      if (node.kind === "dissolve" && previous.kind === "dissolve"
        && (node.controls !== previous.controls
          || !sameJson(node.dissolve.animatedParams, previous.dissolve.animatedParams))) return this.#reset(input);
      if (node.kind === "shader" && previous.kind === "shader"
        && (node.shader.evaluate !== previous.shader.evaluate
          || node.controls !== previous.controls
          || node.sourceTime !== previous.sourceTime
          || !sameJson(node.shader.animatedParams, previous.shader.animatedParams)
          || !sameJson(node.shader.uniformBindings, previous.shader.uniformBindings)
          || !sameJson(node.shader.passes.map(p => p.fragment), previous.shader.passes.map(p => p.fragment)))) return this.#reset(input);
      if (node.kind === "space-3d" && previous.kind === "space-3d"
        && (node.space3d.builtinEvaluator !== previous.space3d.builtinEvaluator
          || node.space3d.evaluate !== previous.space3d.evaluate
          || node.controls !== previous.controls
          || !sameJson(node.space3d.animatedParams, previous.space3d.animatedParams)
          || !sameJson(node.space3d.surfaces, previous.space3d.surfaces))) return this.#reset(input);
      const fragment = compileHtmlPictureProgramInternal({ ...input, root: id, nodes: ownGraph(id, node) }, false);
      compiled.push({ id, node, previous, fragment });
    }
    if (compiled.length === 0) return this.#program;
    for (const { id: nodeId, node, previous, fragment } of compiled) {
      const id = htmlPictureElementId(nodeId);
      let compNode = fragment.document.compositor.nodes[id]!;
      if (node.kind === "rgb-transfer" && compNode.kind === "rgb-transfer") {
        const local = fragment.document.transfers[0]!;
        let lut = local.lut;
        if (lut !== undefined) {
          const table = fragment.document.lutTables[lut.table]!;
          let index = lutTables.findIndex(value => JSON.stringify(value) === JSON.stringify(table));
          if (index < 0) { index = lutTables.length; lutTables = [...lutTables, table]; }
          lut = { ...lut, table: index };
        }
        const transfer = { ...local, lut };
        const priorComp = this.#rawCompositor.nodes[id];
        const priorIndex = priorComp?.kind === "rgb-transfer" ? priorComp.transfer : -1;
        const users = this.#transferUsers.get(priorIndex);
        const reusable = users !== undefined && [...users].every(userId => {
          const update = replacements.get(userId);
          return update?.kind === "rgb-transfer" && update.transfer === node.transfer;
        });
        let index = reusable ? priorIndex : transfers.findIndex(value => JSON.stringify(value) === JSON.stringify(transfer));
        if (reusable) { const next = [...transfers]; next[index] = transfer; transfers = next; }
        if (index < 0) { index = transfers.length; transfers = [...transfers, transfer]; }
        compNode = {
          ...compNode,
          transfer: index,
          ...(priorComp?.kind === "rgb-transfer" && priorComp.evaluate !== undefined ? { evaluate: priorComp.evaluate } : {}),
          ...(priorComp?.kind === "rgb-transfer" && priorComp.controls !== undefined ? { controls: priorComp.controls } : {}),
        };
        users?.delete(nodeId);
        const nextUsers = this.#transferUsers.get(index) ?? new Set<string>();
        nextUsers.add(nodeId); this.#transferUsers.set(index, nextUsers);
      } else if (node.kind === "spatial" && compNode.kind === "spatial") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "spatial") {
          compNode = {
            ...compNode,
            ...(priorComp.evaluate === undefined ? {} : { evaluate: priorComp.evaluate }),
            ...(priorComp.controls === undefined ? {} : { controls: priorComp.controls }),
          };
        }
      } else if (node.kind === "blur" && compNode.kind === "blur") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "blur" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (node.kind === "border" && compNode.kind === "border") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "border" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (node.kind === "shadow" && compNode.kind === "shadow") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "shadow" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (node.kind === "dissolve" && compNode.kind === "dissolve") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "dissolve" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (node.kind === "shader" && compNode.kind === "shader") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "shader") {
          compNode = {
            ...compNode,
            passes: compNode.passes.map((pass, idx) => ({ ...pass, shader: priorComp.passes[idx]!.shader })),
            ...(priorComp.evaluate === undefined ? {} : { evaluate: priorComp.evaluate }),
            ...(priorComp.controls === undefined ? {} : { controls: priorComp.controls }),
            ...(priorComp.sourceTime === undefined ? {} : { sourceTime: priorComp.sourceTime }),
          };
        }
      } else if (node.kind === "space-3d" && compNode.kind === "space-3d") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "space-3d") {
          compNode = {
            ...compNode,
            ...(priorComp.builtinEvaluator === undefined ? {} : { builtinEvaluator: priorComp.builtinEvaluator }),
            ...(priorComp.evaluate === undefined ? {} : { evaluate: priorComp.evaluate }),
            ...(priorComp.controls === undefined ? {} : { controls: priorComp.controls }),
          };
        }
      }
      if (JSON.stringify(compNode) !== JSON.stringify(compositorNodes[id])) {
        compositorNodes = { ...compositorNodes, [id]: compNode };
      }
      const nodeSpans = fragment.document.spans[id];
      if (nodeSpans !== undefined && JSON.stringify(nodeSpans) !== JSON.stringify(spans[id])) {
        spans = { ...spans, [id]: nodeSpans };
      }
      this.#own(nodeId, previous, false); this.#own(nodeId, node, true);
      const previousDeps = previous.kind === "canvas"
        ? previous.program.dependencies ?? []
        : previous.kind === "shader" ? previous.dependencies ?? [] : [];
      const previousFonts = previousDeps.flatMap(dependency =>
        dependency.kind === "font" ? [fontDescriptor(dependency, htmlArtifactUrl(`artifact-${htmlPictureElementId(resourceKey(dependency.resource))}`)).id] : []);
      for (const key of previousFonts) if (this.#fontOwners.get(key)?.size === 0) {
        fontMap.delete(key); this.#fontOwners.delete(key);
      }
      for (const face of fragment.document.fonts) fontMap.set(face.id, face);
      const entry = fragment.document.entries.find(value => value.id === id);
      if (entry !== undefined) {
        const index = entries.findIndex(value => value.id === id);
        if (index >= 0) {
          const prior = entries[index]!;
          const replacement = {
            ...entry,
            setup: prior.setup,
            ...(prior.prepare === undefined ? {} : { prepare: prior.prepare }),
            ...(prior.controls === undefined ? {} : { controls: prior.controls }),
            ...(prior.sourceTime === undefined ? {} : { sourceTime: prior.sourceTime }),
          };
          const next = [...entries]; next[index] = replacement; entries = next;
        } else entries = [...entries, entry];
      } else if (entries.some(value => value.id === id)) {
        entries = entries.filter(value => value.id !== id);
      }
      for (const artifact of fragment.artifacts) { artifacts.set(artifact.id, artifact); dirtyArtifacts.add(artifact.id); }
      this.#nodes.set(nodeId, node);
    }
    // A changed record can stop contributing to a still-shared resource's time coverage.
    for (const { previous } of compiled) {
      const dependencies = previous.kind === "canvas"
        ? previous.program.dependencies ?? []
        : previous.kind === "shader" ? previous.dependencies ?? [] : [];
      for (const { resource } of dependencies) dirtyArtifacts.add(`artifact-${htmlPictureElementId(resourceKey(resource))}`);
    }
    for (const id of dirtyArtifacts) {
      const artifact = artifacts.get(id), owners = this.#artifactOwners.get(id);
      if (owners?.size === 0) { artifacts.delete(id); this.#artifactOwners.delete(id); continue; }
      if (artifact !== undefined && owners !== undefined) {
        const contributions = [...owners.values()];
        const pictures = contributions.flatMap(value => value.picture === undefined ? [] : [value.picture]);
        if (pictures.some(value => JSON.stringify(value) !== JSON.stringify(pictures[0]))) throw new Error(`HTML Picture resource ${artifact.resource.address} has conflicting interpretations.`);
        artifacts.set(id, { id, resource: artifact.resource,
          usage: { kind: "frames", spans: mergeSpans(contributions.flatMap(value => value.spans)) },
          ...(pictures[0] === undefined ? { kind: "bytes" } : { kind: "picture", picture: pictures[0] }) });
      }
    }
    const nextRawFonts = [...fontMap.values()].sort((left, right) => left.id.localeCompare(right.id));
    const nextRawArtifacts = dirtyArtifacts.size ? [...artifacts.values()].sort((a, b) => resourceKey(a.resource).localeCompare(resourceKey(b.resource))) : this.#rawArtifacts;
    const nextRawCompositor: PictureCompositorDocument = { ...this.#rawCompositor, nodes: compositorNodes };
    const nextOptimizedCompositor = optimizePictureGraph({
      retainedNodes: input.retainedNodes,
      canvas: old.canvas,
      frameRate: old.frameRate,
      compositor: nextRawCompositor,
      spans,
      transfers,
      lutTables,
      entries,
      timeMaps: old.document.timeMaps,
      setups: old.document.setups,
      artifacts: nextRawArtifacts,
      videoSources: this.#rawVideoSources,
    });
    const pruned = pruneDocumentToCompositor({
      compositor: nextOptimizedCompositor,
      spans,
      fonts: nextRawFonts,
      entries,
      artifacts: nextRawArtifacts,
      videoSources: this.#rawVideoSources,
    });
    const baseNextDocument: Omit<HtmlPictureDocument, "segments"> = {
      ...old.document,
      spans: pruned.spans,
      fonts: pruned.fonts,
      entries: pruned.entries,
      transfers,
      lutTables,
      compositor: nextOptimizedCompositor,
    };
    const segments = computeHtmlPictureSegments({
      frameRate: old.frameRate, frameCount: old.frameCount, canvas: old.canvas,
      document: baseNextDocument, artifacts: pruned.artifacts, videoSources: pruned.videoSources,
    });
    const nextTemporal = segments.reduce<PictureNodeTemporalMode>(
      (acc, seg) => joinPictureTemporalMode(acc, seg.temporal),
      "static",
    );
    this.#rawCompositor = { ...nextRawCompositor, temporal: nextTemporal };
    this.#rawSpans = spans;
    this.#rawFonts = nextRawFonts;
    this.#rawEntries = entries;
    this.#rawArtifacts = nextRawArtifacts;
    this.#program = { ...old,
      artifacts: pruned.artifacts,
      videoSources: pruned.videoSources,
      document: {
        ...baseNextDocument,
        compositor: { ...nextOptimizedCompositor, temporal: nextTemporal },
        segments,
      },
    };
    recordHtmlProgramSuccessor(old, this.#program);
    return this.#program;
  }
  #reset(input: HtmlPictureProgramInput): HtmlProgram {
    const next = new HtmlPictureCompilation(input, this.maxAdditionalTables);
    this.#nodes.clear(); this.#artifactOwners.clear(); this.#fontOwners.clear(); this.#transferUsers.clear();
    for (const [id, value] of next.#nodes) this.#nodes.set(id, value);
    for (const [id, value] of next.#artifactOwners) this.#artifactOwners.set(id, value);
    for (const [id, value] of next.#fontOwners) this.#fontOwners.set(id, value);
    for (const [id, value] of next.#transferUsers) this.#transferUsers.set(id, value);
    this.#rawCompositor = next.#rawCompositor;
    this.#rawSpans = next.#rawSpans;
    this.#rawFonts = next.#rawFonts;
    this.#rawEntries = next.#rawEntries;
    this.#rawArtifacts = next.#rawArtifacts;
    this.#rawVideoSources = next.#rawVideoSources;
    this.#tableCeiling = next.#tableCeiling; this.#input = input; this.#program = next.program;
    return this.#program;
  }
}
