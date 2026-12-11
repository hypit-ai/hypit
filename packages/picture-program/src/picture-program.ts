import { assertHtmlPictureGeometry, type HtmlPictureGeometry, type HtmlPictureRect } from "./picture-space.js";
import { pictureNeedsColorSpaceTransform, type MediaResource, type PictureInterpretation } from "@hypit/media";
import { assertExactTemporalValue, type ExactTemporalValue } from "@hypit/temporal/algebra";
import {
  assertHtmlPictureAnimatedParams,
  assertHtmlPictureBlurProgram,
  assertHtmlPictureBorderProgram,
  assertHtmlPictureDissolveProgram,
  assertHtmlPicturePathMaskProgram,
  assertHtmlPictureShaderProgram,
  assertHtmlPictureShadowProgram,
  assertHtmlPictureSpatialProgram,
  assertHtmlPictureTemporalProgram,
  joinPictureTemporalMode,
  shaderUsesTimeUniforms,
  type HtmlPictureAnimatedTrack,
  type HtmlPictureBlendMode,
  type HtmlPictureBlurProgram,
  type HtmlPictureBorderProgram,
  type HtmlPictureDissolveProgram,
  type HtmlPicturePathMaskProgram,
  type HtmlPictureShaderProgram,
  type HtmlPictureShadowProgram,
  type HtmlPictureSpatialProgram,
  type HtmlPictureTemporalProgram,
  type PictureCompositorDocument,
  type PictureCompositorNode,
  type PictureNodeContract,
  type PictureNodeTemporalMode,
} from "./gpu-compositor.js";
import { assertHtmlLut3d, packHtmlLut3d, type HtmlLut3d } from "./lut3d.js";
import { parseWgslParamsLayout } from "./wgsl-params.js";
import { optimizePictureGraph } from "./optimize-graph.js";
import { assertHtmlProgram, htmlArtifactUrl, recordHtmlProgramSuccessor } from "./program.js";
import type { HtmlPictureReconstruction } from "./reconstruction.js";
import { assertHtmlRgbTransfer, type HtmlRgbTransfer } from "./rgb-transfer.js";
import { assertHtmlCanvasVisual, assertHtmlVisual } from "./visual.js";
import type {
  HtmlArtifact,
  HtmlCanvas,
  HtmlCanvasVisual,
  HtmlFrameSpan,
  HtmlProgram,
  HtmlVideoSource,
  HtmlVisual,
  HtmlVisualDependency,
  PictureTemporalSemantics,
} from "./types.js";

export type HtmlPictureStyle = { readonly name: string; readonly value: string | number };

type HtmlPictureElementBase = {
  readonly id: string;
  readonly spans: readonly HtmlFrameSpan[];
  readonly style: readonly HtmlPictureStyle[];
  /** Static spatial placement, independent from component inputs and temporal plans. */
  readonly transform?: string;
  readonly geometry?: HtmlPictureGeometry;
};

type HtmlRasterExtent = HtmlPictureElementBase & {
  readonly size: { readonly width: number; readonly height: number };
  readonly raster: { readonly width: number; readonly height: number };
};

type HtmlRasterPicture = HtmlRasterExtent & { readonly content: HtmlPictureElement };

export type HtmlPictureElement =
  | (HtmlPictureElementBase & {
      readonly kind: "box";
      readonly children: readonly HtmlPictureElement[];
      readonly blendMode?: HtmlPictureBlendMode;
      readonly opacity?: number;
      readonly isolate?: boolean;
    })
  | (HtmlRasterPicture & {
      readonly kind: "alpha-mask";
      readonly matte: HtmlPictureElement;
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    })
  | (HtmlRasterPicture & {
      readonly kind: "alpha-mix";
      readonly effect: HtmlPictureElement;
      readonly matte: HtmlPictureElement;
      readonly mode?: "alpha" | "luma";
      readonly invert?: boolean;
      readonly feather?: number;
      readonly featherParam?: string;
      readonly opacity?: number;
      readonly opacityParam?: string;
      readonly opacityScale?: number;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "blur";
      readonly content: HtmlPictureElement;
      readonly blur: HtmlPictureBlurProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "border";
      readonly content: HtmlPictureElement;
      readonly border: HtmlPictureBorderProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "shadow";
      readonly content: HtmlPictureElement;
      readonly shadow: HtmlPictureShadowProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "dissolve";
      readonly outgoing: HtmlPictureElement;
      readonly incoming: HtmlPictureElement;
      readonly dissolve: HtmlPictureDissolveProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "path-mask";
      readonly pathMask: HtmlPicturePathMaskProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
    })
  | (HtmlRasterPicture & {
      readonly kind: "rgb-transfer";
      readonly transfer: HtmlRgbTransfer;
      readonly evaluate?: string;
      readonly data?: unknown;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    })
  | (HtmlPictureElementBase & {
      /** Explicit DAG edge pointing to an already-defined Picture element in the same program. */
      readonly kind: "ref";
      readonly target: string;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "spatial";
      readonly content: HtmlPictureElement;
      readonly spatial: HtmlPictureSpatialProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "temporal";
      readonly content: HtmlPictureElement;
      readonly temporal: HtmlPictureTemporalProgram;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "shader";
      readonly inputs: readonly { readonly name: string; readonly element: HtmlPictureElement }[];
      readonly shader: HtmlPictureShaderProgram;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
      readonly sourceTimes?: Readonly<Record<number, ExactTemporalValue>>;
      readonly dependencies?: readonly HtmlVisualDependency[];
    })
  | (HtmlPictureElementBase & {
      readonly kind: "canvas";
      readonly program: HtmlCanvasVisual;
      readonly inputs?: readonly { readonly name: string; readonly element: HtmlPictureElement }[];
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
      /** Source visuals receive only this exact time. Keys use local sample indices. */
      readonly sourceTimes?: Readonly<Record<number, ExactTemporalValue>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "program";
      readonly program: HtmlVisual;
      readonly controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>;
      readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
      /** Source visuals receive only this exact time. Keys use local sample indices. */
      readonly sourceTimes?: Readonly<Record<number, ExactTemporalValue>>;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "image";
      readonly resource: MediaResource;
      readonly picture: PictureInterpretation;
    })
  | (HtmlPictureElementBase & {
      readonly kind: "video";
      readonly assetPath?: string;
      readonly resource: MediaResource;
      readonly streamIndex: number;
      readonly presentationStart: ExactTemporalValue;
      readonly interpretation: HtmlVideoSource["interpretation"];
      readonly sourceFrames: HtmlVideoSource["sourceFrames"];
      readonly reconstruction?: HtmlPictureReconstruction;
    });

export type HtmlPictureProgramInput = {
  readonly id: string;
  readonly frameRate: { readonly numerator: number; readonly denominator: number };
  readonly frameCount: number;
  /** Logical output frames represented by this compact batch, in observed order. */
  readonly outputFrames?: readonly number[];
  /** Duration of the logical output clock, independent of this batch's sample count. */
  readonly outputFrameCount?: number;
  readonly canvas: HtmlCanvas;
  readonly root: HtmlPictureElement;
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

export type HtmlDocumentNode = { readonly html: string; readonly children: readonly string[] };
export type HtmlPictureDocument = {
  readonly root: string;
  readonly nodes: Readonly<Record<string, HtmlDocumentNode>>;
  readonly spans: Readonly<Record<string, readonly HtmlFrameSpan[]>>;
  readonly styles: Readonly<Record<string, string>>;
  readonly transforms: Readonly<Record<string, string>>;
  readonly compositor: PictureCompositorDocument;
  readonly segments?: readonly HtmlPictureSegment[];
  readonly entries: readonly {
    readonly id: string;
    readonly kind?: "html" | "canvas";
    readonly sourceTimes?: Readonly<Record<number, ExactTemporalValue>>;
    readonly controls?: Readonly<Record<string, number>>;
    readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    readonly data?: unknown;
    readonly reference?: HtmlPictureRect;
    readonly prepare?: number;
    readonly setup: number;
    readonly temporal?: PictureTemporalSemantics;
    readonly resources: Readonly<Record<string, string>>;
  }[];
  readonly setups: readonly string[];
  readonly controlPlans: readonly (readonly (ExactTemporalValue | null)[])[];
  readonly outputFrames: readonly number[] | null;
  readonly outputFrameCount: number;
  readonly drawableVisualAssets: readonly { readonly id: string; readonly urls: readonly string[] }[];
  readonly transfers: readonly (Omit<HtmlRgbTransfer, "lut"> & { readonly lut?: { readonly table: number; readonly amount: number } | undefined })[];
  readonly lutTables: readonly ReturnType<typeof packHtmlLut3d>[];
};

function hash128(text: string): string {
  const words = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  for (let index = 0; index < text.length; index++) {
    const ch = text.charCodeAt(index);
    words[0] = Math.imul(words[0]! ^ ch, 0x01000193);
    words[1] = Math.imul(words[1]! ^ ch, 0x85ebca6b);
    words[2] = Math.imul(words[2]! ^ ch, 0xc2b2ae35);
    words[3] = Math.imul(words[3]! ^ ch, 0x27d4eb2d);
  }
  return words.map(value => (value >>> 0).toString(16).padStart(8, "0")).join("");
}

function exactTimeSec(value: ExactTemporalValue): number {
  return Number(value.ticks) * value.timeBase.numerator / value.timeBase.denominator;
}

/** Frame-rate-independent motion fingerprint (slope + intercept) for a sampled time series across [start, end). */
function motionFingerprint(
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
  const lutHashes = doc.lutTables.map(table => {
    const data = table.rgb;
    const step = Math.max(1, Math.floor(data.length / 256));
    let sample = String(table.size) + ":" + data.length + ":";
    for (let i = 0; i < data.length; i += step) sample += data[i];
    return hash128(sample);
  });
  const sharedFontStyles = Object.entries(doc.styles)
    .filter(([id]) => doc.nodes[id] === undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, css]) => css);

  const isActiveAt = (nodeId: string, frame: number): boolean => {
    const s = doc.spans[nodeId];
    return s !== undefined && s.some(span => frame >= span.startFrame && frame < span.endFrameExclusive);
  };

  const segments: HtmlPictureSegment[] = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const startFrame = cuts[i]!;
    const endFrameExclusive = cuts[i + 1]!;
    if (endFrameExclusive <= startFrame) continue;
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
      if (node.kind === "box") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        activeParts.push(["box", nodeId, node.opacity, node.blendMode]);
        for (const childId of node.children) visit(childId);
        return;
      }
      if (node.kind === "crop") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        activeParts.push(["crop", nodeId, node.rect]);
        visit(node.input);
        return;
      }
      if (node.kind === "remap") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        activeParts.push(["remap", nodeId, node.matrix]);
        visit(node.input);
        return;
      }
      if (node.kind === "image") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        activeParts.push(["image", nodeId, node.reference, artifactByUrl.get(node.url) ?? node.url]);
        return;
      }
      if (node.kind === "video") {
        const src = videoById.get(node.sourceId);
        const motion = src === undefined ? { constant: true, key: null }
          : motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => src.sourceFrames[f]?.position);
        temporal = joinPictureTemporalMode(temporal, motion.constant ? "static" : "pure");
        activeParts.push([
          "video", nodeId, node.reference,
          src?.assetPath ?? src?.resource.address, src?.streamIndex, src?.presentationStart,
          src?.interpretation, src?.reconstruction, motion.key,
        ]);
        return;
      }
      if (node.kind === "html-leaf") {
        const entry = entryById.get(nodeId);
        let motionKey: unknown = null;
        let nodeTemporal: PictureNodeTemporalMode = node.contract.temporal;
        if (nodeTemporal !== "sequential") {
          const hasAnimated = node.animatedParams !== undefined && Object.keys(node.animatedParams).length > 0;
          const hasControls = entry?.controls !== undefined && Object.keys(entry.controls).length > 0;
          if (hasAnimated || hasControls) {
            nodeTemporal = "pure";
          } else if (node.hasSetup) {
            if (entry?.sourceTimes !== undefined) {
              const motion = motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => entry.sourceTimes![f]);
              nodeTemporal = motion.constant ? "static" : "pure";
              motionKey = motion.key;
            } else {
              nodeTemporal = "pure";
            }
          } else {
            nodeTemporal = "static";
          }
        }
        temporal = joinPictureTemporalMode(temporal, nodeTemporal);
        const entryResources = entry === undefined ? undefined
          : Object.fromEntries(Object.entries(entry.resources).map(([k, u]) => [k, artifactByUrl.get(u) ?? u]));
        const controlKeys = entry?.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(entry.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "html-leaf", nodeId, node.reference, node.hasSetup, node.outset, node.animatedParams,
          doc.nodes[nodeId]?.html, doc.styles[nodeId], doc.transforms[nodeId],
          entry?.setup === undefined ? undefined : doc.setups[entry.setup],
          entry?.data, entryResources, motionKey, controlKeys,
        ]);
        return;
      }
      if (node.kind === "canvas-leaf") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const entry = entryById.get(nodeId);
        const motion = entry?.sourceTimes === undefined ? { constant: false, key: "programme" }
          : motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => entry.sourceTimes![f]);
        const entryResources = entry === undefined ? undefined
          : Object.fromEntries(Object.entries(entry.resources).map(([k, u]) => [k, artifactByUrl.get(u) ?? u]));
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "canvas-leaf", nodeId, node.reference, node.temporal, node.animatedParams,
          entry?.prepare === undefined ? undefined : doc.setups[entry.prepare],
          entry?.setup === undefined ? undefined : doc.setups[entry.setup],
          entry?.data, entryResources, motion.key, controlKeys,
        ]);
        if (node.inputs !== undefined) {
          for (const childId of Object.values(node.inputs)) visit(childId);
        }
        return;
      }
      if (node.kind === "rgb-transfer") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const transfer = doc.transfers[node.transfer];
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "rgb-transfer", nodeId, node.reference,
          transfer === undefined ? undefined : { ...transfer, lut: transfer.lut === undefined ? undefined : { hash: lutHashes[transfer.lut.table], amount: transfer.lut.amount } },
          node.evaluate === undefined ? undefined : doc.compositor.evaluators[node.evaluate],
          node.data, node.animatedParams, controlKeys,
        ]);
        visit(node.input);
        return;
      }
      if (node.kind === "spatial") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "spatial", nodeId, node.reference, node.state,
          node.evaluate === undefined ? undefined : doc.compositor.evaluators[node.evaluate],
          node.data, node.animatedParams, controlKeys,
        ]);
        visit(node.input);
        return;
      }
      if (node.kind === "shader") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const passSources = node.passes.map(p => doc.compositor.shaders[p.shader] ?? "");
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        const motion = node.sourceTimes === undefined ? null
          : motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => node.sourceTimes![f]).key;
        activeParts.push([
          "shader", nodeId, node.reference, node.uniforms, node.uniformBindings, node.animatedParams, node.spatial, node.precision,
          node.passes.map((p, idx) => [p.id, p.inputs, p.scale, p.outset, p.precision, passSources[idx]]),
          node.evaluate === undefined ? undefined : doc.compositor.evaluators[node.evaluate],
          node.data, controlKeys, motion,
        ]);
        for (const childId of Object.values(node.inputs)) visit(childId);
        return;
      }
      if (node.kind === "temporal") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const shutterSec = Math.round((node.shutter * frameRate.denominator / frameRate.numerator) * 1e5);
        activeParts.push(["temporal", nodeId, node.reference, node.samples, shutterSec, node.anchor, node.weights, node.decay, node.mode]);
        visit(node.input);
        return;
      }
      if (node.kind === "alpha-mask") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "alpha-mask", nodeId, node.reference, node.mode, node.invert,
          node.feather, node.featherParam, node.opacity, node.opacityParam, node.opacityScale, node.animatedParams, controlKeys,
        ]);
        visit(node.content);
        visit(node.matte);
        return;
      }
      if (node.kind === "alpha-mix") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "alpha-mix", nodeId, node.reference, node.mode, node.invert,
          node.feather, node.featherParam, node.opacity, node.opacityParam, node.opacityScale, node.animatedParams, controlKeys,
        ]);
        visit(node.content);
        visit(node.effect);
        visit(node.matte);
        return;
      }
      if (node.kind === "blur") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push(["blur", nodeId, node.reference, node.radius, node.radiusParam, node.animatedParams, controlKeys]);
        visit(node.input);
        return;
      }
      if (node.kind === "border") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push(["border", nodeId, node.reference, node.color, node.colorParam, node.width, node.widthParam, node.animatedParams, controlKeys]);
        visit(node.input);
        return;
      }
      if (node.kind === "shadow") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "shadow", nodeId, node.reference,
          node.color, node.colorParam, node.opacity, node.opacityParam, node.opacityScale,
          node.offset, node.offsetParam, node.offsetXParam, node.offsetYParam,
          node.blur, node.blurParam, node.outset, node.animatedParams, controlKeys,
        ]);
        visit(node.input);
        return;
      }
      if (node.kind === "dissolve") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push(["dissolve", nodeId, node.reference, node.easing, node.durationSeconds, node.progressControl, controlKeys]);
        visit(node.outgoing);
        visit(node.incoming);
        return;
      }
      if (node.kind === "path-mask") {
        temporal = joinPictureTemporalMode(temporal, node.contract.temporal);
        const controlKeys = node.controls === undefined ? undefined
          : Object.fromEntries(Object.entries(node.controls).map(([k, idx]) => [
            k, motionFingerprint(startFrame, endFrameExclusive, frameRate, doc.outputFrames, f => doc.controlPlans[idx]?.[f]).key,
          ]));
        activeParts.push([
          "path-mask",
          nodeId,
          node.reference,
          node.shapes,
          node.expansion,
          node.expansionParam,
          node.feather,
          node.featherParam,
          node.opacity,
          node.opacityParam,
          node.opacityScale,
          node.outset,
          node.animatedParams,
          controlKeys,
        ]);
      }
    };

    visit(doc.compositor.root);
    const signature = "seg-" + hash128(JSON.stringify([canvas.width, canvas.height, canvas.background, sharedFontStyles, activeParts]));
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

const escapeHtml = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
  .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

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

function cssStyle(value: readonly HtmlPictureStyle[], label: string): string {
  const names = new Set<string>();
  return value.map((entry) => {
    assert(/^(?:--?)?[a-z][a-z0-9-]*$/u.test(entry.name) && !names.has(entry.name),
      `${label} contains an invalid or repeated CSS property ${entry.name}.`);
    names.add(entry.name);
    if (typeof entry.value === "number") assert(Number.isFinite(entry.value), `${label}.${entry.name} is not finite.`);
    else assert(entry.value.length > 0 && !/[;<>{}\\]|!important|[\u0000-\u001f\u007f]/iu.test(entry.value),
      `${label}.${entry.name} is not a self-contained CSS value.`);
    return `${entry.name}:${String(entry.value)}`;
  }).join(";");
}

function parsePx(style: readonly HtmlPictureStyle[], name: string, fallback: number): number {
  const entry = style.find(item => item.name === name);
  if (entry === undefined) return fallback;
  if (typeof entry.value === "number") return entry.value;
  const match = entry.value.match(/^(-?[\d.]+)(?:px)?$/u);
  return match ? Number(match[1]) : fallback;
}

function parseTransform(value: string | undefined): { readonly scale?: number; readonly matrix?: readonly number[] } {
  if (value === undefined) return {};
  const scaleMatch = value.match(/^scale\(\s*(-?[\d.eE+-]+)\s*\)$/u);
  if (scaleMatch) return { scale: Number(scaleMatch[1]) };
  const matMatch = value.match(/^matrix\(\s*([^)]+)\s*\)$/u);
  if (matMatch) {
    const nums = matMatch[1]!.split(",").map(v => Number(v.trim()));
    if (nums.length === 6 && nums.every(Number.isFinite)) {
      return { matrix: [nums[0]!, nums[1]!, 0, 0, nums[2]!, nums[3]!, 0, 0, 0, 0, 1, 0, nums[4]!, nums[5]!, 0, 1] };
    }
  }
  const mat3dMatch = value.match(/^matrix3d\(\s*([^)]+)\s*\)$/u);
  if (mat3dMatch) {
    const nums = mat3dMatch[1]!.split(",").map(v => Number(v.trim()));
    if (nums.length === 16 && nums.every(Number.isFinite)) return { matrix: nums };
  }
  return {};
}

type ArtifactPlan = {
  readonly resource: MediaResource;
  picture?: PictureInterpretation;
  readonly spans: HtmlFrameSpan[];
};

function resourceKey(value: MediaResource): string {
  return `${value.address}\u0000${value.mediaType}\u0000${value.size ?? ""}`;
}

function fontRule(dependency: Extract<NonNullable<HtmlVisual["dependencies"]>[number], { kind: "font" }>, url: string): string {
  const coverage = dependency.unicodeRange === undefined ? "" : `;unicode-range:${dependency.unicodeRange}`;
  return `@font-face{font-family:${JSON.stringify(dependency.family)};src:url(${JSON.stringify(url)});font-weight:${dependency.weight ?? "normal"};font-style:${dependency.style ?? "normal"}${coverage}}`;
}

function collectArtifacts(root: HtmlPictureElement): {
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
  const visit = (element: HtmlPictureElement): void => {
    if (element.kind === "box") element.children.forEach(visit);
    else if (element.kind === "alpha-mask") { visit(element.content); visit(element.matte); }
    else if (element.kind === "alpha-mix") { visit(element.content); visit(element.effect); visit(element.matte); }
    else if (element.kind === "rgb-transfer" || element.kind === "spatial" || element.kind === "temporal"
      || element.kind === "blur" || element.kind === "border" || element.kind === "shadow") visit(element.content);
    else if (element.kind === "dissolve") { visit(element.outgoing); visit(element.incoming); }
    else if (element.kind === "shader") {
      for (const dependency of element.dependencies ?? []) {
        add(dependency.resource, element.spans, dependency.kind === "picture" ? dependency.picture : undefined);
      }
      element.inputs.forEach(input => visit(input.element));
    } else if (element.kind === "canvas") {
      assertHtmlCanvasVisual(element.program);
      for (const dependency of element.program.dependencies ?? []) {
        add(dependency.resource, element.spans, dependency.kind === "picture" ? dependency.picture : undefined);
      }
      (element.inputs ?? []).forEach(entry => visit(entry.element));
    } else if (element.kind === "program") {
      assertHtmlVisual(element.program);
      for (const dependency of element.program.dependencies ?? []) {
        add(dependency.resource, element.spans, dependency.kind === "picture" ? dependency.picture : undefined);
      }
    } else if (element.kind === "image") add(element.resource, element.spans, element.picture);
    else if (element.kind === "video") add(element.resource, element.spans);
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

/** Compile an already-lowered Picture tree to one stable, frame-addressed GPU compositor + HTML leaf document. */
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
  const lutTables = new Map<HtmlLut3d, number>();
  const rgbTransfers = new Map<HtmlRgbTransfer, number>();
  const validateControls = (id: string, controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>) => {
    for (const [name, positions] of Object.entries(controlPositions ?? {})) {
      assert(name.length > 0 && positions.length === input.frameCount,
        `HTML Picture ${id} Control ${name} has the wrong length.`);
    }
  };
  const definedElementIds = new Set<string>();
  const rawRefs = new Map<string, { readonly target: string; readonly spans: readonly HtmlFrameSpan[] }>();
  const validate = (element: HtmlPictureElement): void => {
    if (element.geometry !== undefined) assertHtmlPictureGeometry(element.geometry);
    if (element.transform !== undefined) cssStyle([{ name: "transform", value: element.transform }], `HTML Picture ${element.id}`);
    let previousEnd = -1;
    for (const span of element.spans) {
      assert(Number.isSafeInteger(span.startFrame) && Number.isSafeInteger(span.endFrameExclusive)
        && span.startFrame >= 0 && span.endFrameExclusive > span.startFrame
        && span.endFrameExclusive <= input.frameCount && span.startFrame >= previousEnd,
      `HTML Picture ${element.id} spans are invalid.`);
      previousEnd = span.endFrameExclusive;
    }
    if (element.kind === "ref") {
      assert(typeof element.target === "string" && element.target.length > 0 && element.target !== element.id,
        `HTML Picture DAG ref ${element.id} has an invalid target.`);
      rawRefs.set(element.id, { target: element.target, spans: element.spans });
      return;
    }
    definedElementIds.add(element.id);
    if (element.kind === "box") element.children.forEach(validate);
    else if (element.kind === "alpha-mask" || element.kind === "alpha-mix" || element.kind === "rgb-transfer") {
      const { size, raster } = element;
      assert([size.width, size.height].every(value => Number.isFinite(value) && value > 0)
        && [raster.width, raster.height].every(value => Number.isSafeInteger(value) && value > 0),
      `HTML Picture ${element.id} raster extent is invalid.`);
      validate(element.content);
      if (element.kind === "alpha-mask" || element.kind === "alpha-mix") {
        validate(element.matte);
        assertHtmlPictureAnimatedParams(element.animatedParams, `HTML Picture ${element.id} animatedParams`);
        validateControls(element.id, element.controlPositions);
      }
      if (element.kind === "alpha-mix") validate(element.effect);
      if (element.kind === "rgb-transfer") {
        const { transfer, evaluate, controlPositions, animatedParams } = element;
        assertHtmlRgbTransfer(transfer);
        if (evaluate !== undefined && (typeof evaluate !== "string" || evaluate.trim().length === 0)) {
          throw new Error(`HTML Picture ${element.id} rgb-transfer evaluator must be a non-empty string.`);
        }
        assertHtmlPictureAnimatedParams(animatedParams, `HTML Picture ${element.id} animatedParams`);
        validateControls(element.id, controlPositions);
        const table = transfer.lut?.table;
        if (table !== undefined && !lutTables.has(table)) {
          assertHtmlLut3d(table);
          lutTables.set(table, lutTables.size);
        }
        if (!rgbTransfers.has(transfer)) rgbTransfers.set(transfer, rgbTransfers.size);
      }
    } else if (element.kind === "path-mask") {
      assertHtmlPicturePathMaskProgram(element.pathMask, `HTML Picture ${element.id} path-mask`);
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "spatial") {
      assertHtmlPictureSpatialProgram(element.spatial);
      validate(element.content);
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "temporal") {
      assertHtmlPictureTemporalProgram(element.temporal);
      validate(element.content);
    } else if (element.kind === "blur") {
      assertHtmlPictureBlurProgram(element.blur, `HTML Picture ${element.id} blur`);
      validate(element.content);
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "border") {
      assertHtmlPictureBorderProgram(element.border, `HTML Picture ${element.id} border`);
      validate(element.content);
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "shadow") {
      assertHtmlPictureShadowProgram(element.shadow, `HTML Picture ${element.id} shadow`);
      validate(element.content);
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "dissolve") {
      assertHtmlPictureDissolveProgram(element.dissolve, `HTML Picture ${element.id} dissolve`);
      validate(element.outgoing);
      validate(element.incoming);
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "shader") {
      assertHtmlPictureShaderProgram(element.shader);
      element.inputs.forEach(entry => validate(entry.element));
      for (const [key, time] of Object.entries(element.sourceTimes ?? {})) {
        assert(Number.isSafeInteger(Number(key)) && Number(key) >= 0 && Number(key) < input.frameCount,
          `HTML Picture ${element.id} source sampling index is invalid.`);
        assertExactTemporalValue(time, `HTML Picture ${element.id} source time`);
      }
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "canvas") {
      assertHtmlCanvasVisual(element.program);
      assertHtmlPictureAnimatedParams(element.animatedParams, `HTML Picture ${element.id} animatedParams`);
      (element.inputs ?? []).forEach(entry => validate(entry.element));
      for (const [key, time] of Object.entries(element.sourceTimes ?? {})) {
        assert(Number.isSafeInteger(Number(key)) && Number(key) >= 0 && Number(key) < input.frameCount,
          `HTML Picture ${element.id} source sampling index is invalid.`);
        assertExactTemporalValue(time, `HTML Picture ${element.id} source time`);
      }
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "program") {
      assertHtmlVisual(element.program);
      assertHtmlPictureAnimatedParams(element.animatedParams, `HTML Picture ${element.id} animatedParams`);
      for (const [key, time] of Object.entries(element.sourceTimes ?? {})) {
        assert(Number.isSafeInteger(Number(key)) && Number(key) >= 0 && Number(key) < input.frameCount,
          `HTML Picture ${element.id} source sampling index is invalid.`);
        assertExactTemporalValue(time, `HTML Picture ${element.id} source time`);
      }
      validateControls(element.id, element.controlPositions);
    } else if (element.kind === "video") {
      assert(Number.isSafeInteger(element.streamIndex) && element.streamIndex >= 0
        && element.sourceFrames.length === input.frameCount,
      `HTML Picture ${element.id} video sampling plan is invalid.`);
    }
  };
  validate(input.root);
  const refTargets = new Map<string, string>();
  const extraSpansByTarget = new Map<string, HtmlFrameSpan[]>();
  for (const [refId, info] of rawRefs) {
    let cursor = info.target;
    const chain = new Set<string>([refId]);
    while (rawRefs.has(cursor)) {
      assert(!chain.has(cursor), `HTML Picture DAG ref ${refId} forms a cycle.`);
      chain.add(cursor);
      cursor = rawRefs.get(cursor)!.target;
    }
    assert(definedElementIds.has(cursor), `HTML Picture DAG ref ${refId} points to missing target ${cursor}.`);
    refTargets.set(refId, cursor);
    if (info.spans.length > 0) {
      const bucket = extraSpansByTarget.get(cursor) ?? [];
      bucket.push(...info.spans);
      extraSpansByTarget.set(cursor, bucket);
    }
  }
  const resolveElementDomId = (id: string): string => htmlPictureElementId(refTargets.get(id) ?? id);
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
  const { artifacts, ids } = collectArtifacts(input.root);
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
  const controlPlans = new Map<string, number>();
  const intern = (table: Map<string, number>, value: string): number => {
    const existing = table.get(value);
    if (existing !== undefined) return existing;
    const index = table.size;
    table.set(value, index);
    return index;
  };
  const internControls = (controlPositions?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>) => {
    if (controlPositions === undefined) return undefined;
    const entries = Object.entries(controlPositions);
    if (entries.length === 0) return undefined;
    return Object.fromEntries(entries.map(([name, positions]) => [name, intern(controlPlans, JSON.stringify(positions))]));
  };
  const drawableVisualAssets: { readonly id: string; readonly urls: readonly string[] }[] = [];
  const programs: {
    readonly id: string;
    readonly kind?: "html" | "canvas";
    readonly sourceTimes?: Readonly<Record<number, ExactTemporalValue>>;
    readonly controls?: Readonly<Record<string, number>>;
    readonly animatedParams?: Readonly<Record<string, HtmlPictureAnimatedTrack>>;
    readonly data?: unknown;
    readonly reference?: HtmlPictureRect;
    readonly prepare?: number;
    readonly setup: number;
    readonly temporal?: PictureTemporalSemantics;
    readonly resources: Readonly<Record<string, string>>;
  }[] = [];
  const styles: Record<string, string> = Object.create(null);
  const transforms: Record<string, string> = Object.create(null);
  const spans: Record<string, readonly HtmlFrameSpan[]> = Object.create(null);
  const compositorNodes: Record<string, PictureCompositorNode> = Object.create(null);
  const fontRules = new Set<string>();
  const nodes: Record<string, HtmlDocumentNode> = Object.create(null);
  const elementReference = (element: HtmlPictureElement): HtmlPictureRect => {
    if (element.geometry !== undefined) return element.geometry.reference;
    if ("size" in element) return { x: 0, y: 0, width: element.size.width, height: element.size.height };
    return {
      x: 0, y: 0,
      width: parsePx(element.style, "width", input.canvas.width),
      height: parsePx(element.style, "height", input.canvas.height),
    };
  };
  const render = (element: HtmlPictureElement): string => {
    if (element.kind === "ref") return "";
    const domId = htmlPictureElementId(element.id);
    assert(nodes[domId] === undefined, `HTML Picture repeats identity ${element.id}.`);
    const html = renderNode(element);
    nodes[domId] = { html, children: [...html.matchAll(/<template data-hypit-child="([^"]+)"><\/template>/gu)].map(match => match[1]!) };
    return `<template data-hypit-child="${domId}"></template>`;
  };
  const renderNode = (element: HtmlPictureElement): string => {
    if (element.kind === "ref") return "";
    const domId = htmlPictureElementId(element.id);
    const reference = elementReference(element);
    const mergedSpans = extraSpansByTarget.has(element.id)
      ? mergeSpans([...element.spans, ...extraSpansByTarget.get(element.id)!])
      : element.spans.map((span) => ({ startFrame: span.startFrame, endFrameExclusive: span.endFrameExclusive }));
    spans[domId] = mergedSpans;
    if (element.transform !== undefined) transforms[domId] = element.transform;
    const geometry = element.geometry === undefined ? "" : ` data-hypit-geometry="${escapeHtml(JSON.stringify({ ...element.geometry,
      ...("input" in element.geometry ? { input: resolveElementDomId(element.geometry.input) } : {}),
      ...("inputs" in element.geometry ? { inputs: element.geometry.inputs.map(resolveElementDomId) } : {}),
    }))}"`;
    const common = `${geometry} id="${domId}" data-hypit-element-id="${escapeHtml(element.id)}" style="${escapeHtml(cssStyle(element.style, `HTML Picture ${element.id}`))}"`;
    if (mergedSpans.length === 0) {
      compositorNodes[domId] = { kind: "box", children: [], reference, contract: { temporal: "static" } };
      return `<div ${common}></div>`;
    }
    if (element.kind === "box") {
      const childMarkup = element.children.map(child => render(child)).join("");
      if (element.geometry?.kind === "crop") {
        compositorNodes[domId] = {
          kind: "crop",
          input: resolveElementDomId(element.geometry.input),
          rect: element.geometry.rect,
          reference,
          contract: { temporal: "static" },
        };
      } else if (element.geometry?.kind === "map") {
        compositorNodes[domId] = {
          kind: "remap",
          input: resolveElementDomId(element.geometry.input),
          matrix: element.geometry.matrix,
          reference,
          contract: { temporal: "static" },
        };
      } else {
        const clip = element.style.some(item => item.name === "overflow" && item.value === "hidden");
        const left = parsePx(element.style, "left", 0);
        const top = parsePx(element.style, "top", 0);
        const rawTransform = element.transform ?? (typeof element.style.find(item => item.name === "transform")?.value === "string"
          ? String(element.style.find(item => item.name === "transform")!.value) : undefined);
        const parsed = parseTransform(rawTransform);
        compositorNodes[domId] = {
          kind: "box",
          children: element.children.map(child => resolveElementDomId(child.id)),
          reference,
          contract: { temporal: "static" },
          ...(clip ? { clip: true } : {}),
          ...(left !== 0 || top !== 0 ? { offset: [left, top] as const } : {}),
          ...(parsed.scale !== undefined ? { scale: parsed.scale } : {}),
          ...(parsed.matrix !== undefined ? { matrix: parsed.matrix } : {}),
          ...(element.blendMode !== undefined ? { blendMode: element.blendMode } : {}),
          ...(element.opacity !== undefined ? { opacity: element.opacity } : {}),
          ...(element.isolate ? { isolate: true } : {}),
        };
      }
      return `<div ${common}>${childMarkup}</div>`;
    }
    if (element.kind === "alpha-mask") {
      const content = render(element.content);
      const matte = render(element.matte);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode = hasEntries(element.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "alpha-mask",
        content: resolveElementDomId(element.content.id),
        matte: resolveElementDomId(element.matte.id),
        ...(element.mode !== undefined ? { mode: element.mode } : {}),
        ...(element.invert ? { invert: true } : {}),
        ...(element.feather !== undefined ? { feather: element.feather } : {}),
        ...(element.featherParam !== undefined ? { featherParam: element.featherParam } : {}),
        ...(element.opacity !== undefined ? { opacity: element.opacity } : {}),
        ...(element.opacityParam !== undefined ? { opacityParam: element.opacityParam } : {}),
        ...(element.opacityScale !== undefined ? { opacityScale: element.opacityScale } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.animatedParams !== undefined ? { animatedParams: element.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}${matte}</div>`;
    }
    if (element.kind === "alpha-mix") {
      const content = render(element.content);
      const effect = render(element.effect);
      const matte = render(element.matte);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode = hasEntries(element.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "alpha-mix",
        content: resolveElementDomId(element.content.id),
        effect: resolveElementDomId(element.effect.id),
        matte: resolveElementDomId(element.matte.id),
        ...(element.mode !== undefined ? { mode: element.mode } : {}),
        ...(element.invert ? { invert: true } : {}),
        ...(element.feather !== undefined ? { feather: element.feather } : {}),
        ...(element.featherParam !== undefined ? { featherParam: element.featherParam } : {}),
        ...(element.opacity !== undefined ? { opacity: element.opacity } : {}),
        ...(element.opacityParam !== undefined ? { opacityParam: element.opacityParam } : {}),
        ...(element.opacityScale !== undefined ? { opacityScale: element.opacityScale } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.animatedParams !== undefined ? { animatedParams: element.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}${effect}${matte}</div>`;
    }
    if (element.kind === "blur") {
      const content = render(element.content);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode = hasEntries(element.blur.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "blur",
        input: resolveElementDomId(element.content.id),
        radius: element.blur.radius,
        ...(element.blur.radiusParam !== undefined ? { radiusParam: element.blur.radiusParam } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.blur.animatedParams !== undefined ? { animatedParams: element.blur.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}</div>`;
    }
    if (element.kind === "border") {
      const content = render(element.content);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode = hasEntries(element.border.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "border",
        input: resolveElementDomId(element.content.id),
        color: element.border.color,
        ...(element.border.colorParam !== undefined ? { colorParam: element.border.colorParam } : {}),
        width: element.border.width,
        ...(element.border.widthParam !== undefined ? { widthParam: element.border.widthParam } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.border.animatedParams !== undefined ? { animatedParams: element.border.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}</div>`;
    }
    if (element.kind === "shadow") {
      const content = render(element.content);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode = hasEntries(element.shadow.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "shadow",
        input: resolveElementDomId(element.content.id),
        color: element.shadow.color,
        ...(element.shadow.colorParam !== undefined ? { colorParam: element.shadow.colorParam } : {}),
        opacity: element.shadow.opacity,
        ...(element.shadow.opacityParam !== undefined ? { opacityParam: element.shadow.opacityParam } : {}),
        ...(element.shadow.opacityScale !== undefined ? { opacityScale: element.shadow.opacityScale } : {}),
        offset: element.shadow.offset,
        ...(element.shadow.offsetParam !== undefined ? { offsetParam: element.shadow.offsetParam } : {}),
        ...(element.shadow.offsetXParam !== undefined ? { offsetXParam: element.shadow.offsetXParam } : {}),
        ...(element.shadow.offsetYParam !== undefined ? { offsetYParam: element.shadow.offsetYParam } : {}),
        blur: element.shadow.blur,
        ...(element.shadow.blurParam !== undefined ? { blurParam: element.shadow.blurParam } : {}),
        ...(element.shadow.outset !== undefined ? { outset: element.shadow.outset } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.shadow.animatedParams !== undefined ? { animatedParams: element.shadow.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}</div>`;
    }
    if (element.kind === "dissolve") {
      const outgoing = render(element.outgoing);
      const incoming = render(element.incoming);
      const controls = internControls(element.controlPositions);
      compositorNodes[domId] = {
        kind: "dissolve",
        outgoing: resolveElementDomId(element.outgoing.id),
        incoming: resolveElementDomId(element.incoming.id),
        ...(element.dissolve.easing !== undefined ? { easing: element.dissolve.easing } : {}),
        durationSeconds: element.dissolve.durationSeconds,
        ...(element.dissolve.progressControl !== undefined ? { progressControl: element.dissolve.progressControl } : {}),
        ...(controls !== undefined ? { controls } : {}),
        reference,
        contract: { temporal: "pure" },
      };
      return `<div ${common}>${outgoing}${incoming}</div>`;
    }
    if (element.kind === "path-mask") {
      const pm = element.pathMask;
      const controls = internControls(element.controlPositions);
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
      return `<div ${common}></div>`;
    }
    if (element.kind === "rgb-transfer") {
      const content = render(element.content);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode =
        element.evaluate !== undefined || hasEntries(element.animatedParams) || (element.transfer.detail?.grain ?? 0) > 0
          ? "pure"
          : "static";
      compositorNodes[domId] = {
        kind: "rgb-transfer",
        input: resolveElementDomId(element.content.id),
        transfer: rgbTransfers.get(element.transfer)!,
        ...(element.evaluate !== undefined ? { evaluate: intern(evaluators, element.evaluate) } : {}),
        ...(element.data !== undefined ? { data: element.data } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.animatedParams !== undefined ? { animatedParams: element.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}</div>`;
    }
    if (element.kind === "spatial") {
      const content = render(element.content);
      const controls = internControls(element.controlPositions);
      const temporal: PictureNodeTemporalMode =
        element.spatial.evaluate !== undefined || hasEntries(element.spatial.animatedParams) ? "pure" : "static";
      compositorNodes[domId] = {
        kind: "spatial",
        input: resolveElementDomId(element.content.id),
        ...(element.spatial.state !== undefined ? { state: element.spatial.state } : {}),
        ...(element.spatial.evaluate !== undefined ? { evaluate: intern(evaluators, element.spatial.evaluate) } : {}),
        ...(element.spatial.data !== undefined ? { data: element.spatial.data } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.spatial.animatedParams !== undefined ? { animatedParams: element.spatial.animatedParams } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${content}</div>`;
    }
    if (element.kind === "temporal") {
      const content = render(element.content);
      compositorNodes[domId] = {
        kind: "temporal",
        input: resolveElementDomId(element.content.id),
        samples: element.temporal.samples,
        shutter: element.temporal.shutter,
        ...(element.temporal.anchor !== undefined ? { anchor: element.temporal.anchor } : {}),
        ...(element.temporal.weights !== undefined ? { weights: element.temporal.weights } : {}),
        ...(element.temporal.decay !== undefined ? { decay: element.temporal.decay } : {}),
        ...(element.temporal.mode !== undefined ? { mode: element.temporal.mode } : {}),
        reference,
        contract: { temporal: "pure" },
      };
      return `<div ${common}>${content}</div>`;
    }
    if (element.kind === "shader") {
      const childMarkup = element.inputs.map(entry => render(entry.element)).join("");
      const controls = internControls(element.controlPositions);
      const resources = element.dependencies === undefined || element.dependencies.length === 0 ? undefined
        : Object.fromEntries(element.dependencies.map(dependency => [dependency.id, artifactUrl(dependency.resource)]));
      const temporal: PictureNodeTemporalMode =
        element.shader.evaluate !== undefined
          || hasEntries(element.shader.uniformBindings)
          || hasEntries(element.shader.animatedParams)
          || shaderUsesTimeUniforms(element.shader.passes)
          ? "pure"
          : "static";
      compositorNodes[domId] = {
        kind: "shader",
        inputs: Object.fromEntries(element.inputs.map(entry => [entry.name, resolveElementDomId(entry.element.id)])),
        passes: element.shader.passes.map(pass => ({
          id: pass.id,
          shader: intern(shaders, pass.fragment),
          inputs: pass.inputs,
          ...(pass.scale !== undefined ? { scale: pass.scale } : {}),
          ...(pass.outset !== undefined ? { outset: pass.outset } : {}),
          ...(pass.precision !== undefined ? { precision: pass.precision } : {}),
        })),
        ...(element.shader.uniforms !== undefined ? { uniforms: element.shader.uniforms } : {}),
        ...(element.shader.uniformBindings !== undefined ? { uniformBindings: element.shader.uniformBindings } : {}),
        ...(element.shader.animatedParams !== undefined ? { animatedParams: element.shader.animatedParams } : {}),
        ...(element.shader.evaluate !== undefined ? { evaluate: intern(evaluators, element.shader.evaluate) } : {}),
        ...(element.shader.data !== undefined ? { data: element.shader.data } : {}),
        ...(controls !== undefined ? { controls } : {}),
        ...(element.sourceTimes !== undefined ? { sourceTimes: element.sourceTimes } : {}),
        ...(resources !== undefined ? { resources } : {}),
        ...(element.shader.spatial !== undefined ? { spatial: element.shader.spatial } : {}),
        ...(element.shader.precision !== undefined ? { precision: element.shader.precision } : {}),
        reference,
        contract: { temporal },
      };
      return `<div ${common}>${childMarkup}</div>`;
    }
    if (element.kind === "canvas") {
      const childInputs = element.inputs ?? [];
      const childMarkup = childInputs.map(entry => render(entry.element)).join("");
      const controls = internControls(element.controlPositions);
      const resources = Object.fromEntries((element.program.dependencies ?? []).map((dependency) =>
        [dependency.id, artifactUrl(dependency.resource)]));
      for (const dependency of element.program.dependencies ?? []) if (dependency.kind === "font") {
        fontRules.add(fontRule(dependency, artifactUrl(dependency.resource)));
      }
      programs.push({
        id: domId,
        kind: "canvas",
        reference,
        ...(element.sourceTimes === undefined ? {} : { sourceTimes: element.sourceTimes }),
        ...(controls === undefined ? {} : { controls }),
        ...(element.animatedParams === undefined ? {} : { animatedParams: element.animatedParams }),
        ...(element.program.data === undefined ? {} : { data: element.program.data }),
        ...(element.program.prepare === undefined ? {} : { prepare: intern(setups, element.program.prepare) }),
        setup: intern(setups, element.program.setup),
        ...(element.program.temporal === undefined ? {} : { temporal: element.program.temporal }),
        resources,
      });
      const canvasContract: PictureNodeContract = {
        temporal: element.program.temporal?.mode === "sequential" ? "sequential" : "pure",
        ...(element.program.prepare !== undefined ? { asyncPrepare: true } : {}),
        ...(element.program.temporal?.mode === "sequential" && element.program.temporal.checkpointable ? { checkpointable: true } : {}),
      };
      compositorNodes[domId] = {
        kind: "canvas-leaf",
        reference,
        contract: canvasContract,
        ...(childInputs.length > 0 ? {
          inputs: Object.fromEntries(childInputs.map(entry => [entry.name, resolveElementDomId(entry.element.id)])),
        } : {}),
        ...(controls === undefined ? {} : { controls }),
        ...(element.animatedParams === undefined ? {} : { animatedParams: element.animatedParams }),
        ...(element.program.temporal === undefined ? {} : { temporal: element.program.temporal }),
      };
      const fragment = (element.program.html ?? "<canvas></canvas>").replace(
        /hypit-dependency:\/\/([^\s"'<>]+)/gu,
        (_value, dependencyId: string) => {
          const dependency = (element.program.dependencies ?? []).find((entry) => entry.id === decodeURIComponent(dependencyId));
          assert(dependency !== undefined, `Canvas visual ${element.id} references undeclared dependency ${dependencyId}.`);
          return artifactUrl(dependency.resource);
        },
      );
      return `<div ${common}>${fragment}${childMarkup}</div>`;
    }
    if (element.kind === "program") {
      if (element.program.css !== undefined) styles[domId] = `@scope (#${domId}) {${element.program.css}}`;
      const resources = Object.fromEntries((element.program.dependencies ?? []).map((dependency) =>
        [dependency.id, artifactUrl(dependency.resource)]));
      {
        const urls = [...new Set((element.program.dependencies ?? []).filter(dependency =>
          dependency.resource.mediaType.startsWith("image/")).map(dependency => resources[dependency.id]!))];
        if (urls.length > 0) drawableVisualAssets.push({ id: domId, urls });
      }
      for (const dependency of element.program.dependencies ?? []) if (dependency.kind === "font") {
        fontRules.add(fontRule(dependency, artifactUrl(dependency.resource)));
      }
      const controls = internControls(element.controlPositions);
      if (element.program.setup !== undefined) {
        programs.push({
          id: domId,
          ...(element.geometry === undefined ? {} : { reference: element.geometry.reference }),
          ...(element.sourceTimes === undefined ? {} : { sourceTimes: element.sourceTimes }),
          ...(controls === undefined ? {} : { controls }),
          ...(element.animatedParams === undefined ? {} : { animatedParams: element.animatedParams }),
          ...(element.program.data === undefined ? {} : { data: element.program.data }),
          setup: intern(setups, element.program.setup),
          resources,
        });
      }
      const htmlTemporal: PictureNodeTemporalMode =
        element.program.temporal?.mode === "sequential"
          ? "sequential"
          : (element.program.setup !== undefined || hasEntries(element.animatedParams) ? "pure" : "static");
      compositorNodes[domId] = {
        kind: "html-leaf",
        reference,
        contract: { temporal: htmlTemporal },
        hasSetup: element.program.setup !== undefined,
        ...(element.program.outset === undefined ? {} : { outset: element.program.outset }),
        ...(element.program.temporal === undefined ? {} : { temporal: element.program.temporal }),
        ...(element.animatedParams === undefined ? {} : { animatedParams: element.animatedParams }),
      };
      const fragment = element.program.html.replace(
        /hypit-dependency:\/\/([^\s"'<>]+)/gu,
        (_value, dependencyId: string) => {
          const dependency = (element.program.dependencies ?? []).find((entry) => entry.id === decodeURIComponent(dependencyId));
          assert(dependency !== undefined, `HTML visual ${element.id} references undeclared dependency ${dependencyId}.`);
          return artifactUrl(dependency.resource);
        },
      );
      return `<div ${common}>${fragment}</div>`;
    }
    const cors = ' crossorigin="anonymous"';
    if (element.kind === "image") {
      const url = artifactUrl(element.resource);
      const needsImageNorm = pictureNeedsColorSpaceTransform(element.picture) || element.picture.alphaMode === "premultiplied";
      compositorNodes[domId] = {
        kind: "image",
        url,
        reference,
        contract: { temporal: "static" },
        ...(needsImageNorm ? { picture: structuredClone(element.picture) } : {}),
      };
      return `<img ${common}${cors} data-hypit-artifact-src="${url}"/>`;
    }
    const sourceId = `source-${domId}`;
    const artifactId = artifactIdFor(element.resource);
    videoSources.push({
      id: sourceId,
      elementId: domId,
      artifactId,
      ...(element.assetPath === undefined ? {} : { assetPath: element.assetPath }),
      resource: structuredClone(element.resource),
      streamIndex: element.streamIndex,
      presentationStart: structuredClone(element.presentationStart),
      interpretation: structuredClone(element.interpretation),
      usage: element.spans.length === 0 ? { kind: "never" } : { kind: "frames", spans: element.spans.map((span) => ({ ...span })) },
      sourceFrames: structuredClone(element.sourceFrames),
      ...(element.reconstruction === undefined ? {} : {
        reconstruction: structuredClone(element.reconstruction),
      }),
    });
    compositorNodes[domId] = {
      kind: "video",
      sourceId,
      reference,
      contract: { temporal: videoHasVaryingSamples(element.sourceFrames) ? "pure" : "static" },
    };
    return `<div ${common}></div>`;
  };
  render(input.root);
  const rootId = resolveElementDomId(input.root.id);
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
  };
  const allStyles = { ...Object.fromEntries([...fontRules].map(rule => [htmlPictureElementId(rule), rule])), ...styles };
  const packedLutTables = [...lutTables.keys()].map(packHtmlLut3d);
  const setupList = [...setups.keys()];
  const finalCompositor = optimize
    ? optimizePictureGraph({
        compositor: rawCompositor,
        spans,
        transfers,
        lutTables: packedLutTables,
        entries: programs,
        setups: setupList,
        htmlNodes: nodes,
        styles: allStyles,
        artifacts,
        videoSources,
      })
    : rawCompositor;
  const baseDocument: Omit<HtmlPictureDocument, "segments"> = {
    root: rootId, nodes, spans, transforms,
    compositor: finalCompositor,
    styles: allStyles,
    entries: programs,
    setups: setupList, controlPlans: [...controlPlans.keys()].map(value => JSON.parse(value)),
    outputFrames: input.outputFrames ?? null, outputFrameCount, drawableVisualAssets,
    transfers, lutTables: packedLutTables,
  };
  const segments = computeHtmlPictureSegments({
    frameRate: input.frameRate, frameCount: input.frameCount, canvas: input.canvas,
    document: baseDocument, artifacts, videoSources,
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
    canvas: structuredClone(input.canvas), artifacts, videoSources, document,
  };
  assertHtmlProgram(program);
  return program;
}

function elementChildren(element: HtmlPictureElement): readonly HtmlPictureElement[] {
  if (element.kind === "box") return element.children;
  if (element.kind === "alpha-mask") return [element.content, element.matte];
  if (element.kind === "alpha-mix") return [element.content, element.effect, element.matte];
  if (element.kind === "rgb-transfer" || element.kind === "spatial" || element.kind === "temporal"
    || element.kind === "blur" || element.kind === "border" || element.kind === "shadow") return [element.content];
  if (element.kind === "dissolve") return [element.outgoing, element.incoming];
  if (element.kind === "shader") return element.inputs.map(entry => entry.element);
  if (element.kind === "canvas") return (element.inputs ?? []).map(entry => entry.element);
  return [];
}

/** Compile one element's own record; child shells remain owned by their existing records. */
function ownElement(element: HtmlPictureElement): HtmlPictureElement {
  const placeholder = (child: HtmlPictureElement): HtmlPictureElement => ({
    kind: "box",
    id: child.kind === "ref" ? child.target : child.id,
    spans: [],
    style: [],
    children: [],
  });
  if (element.kind === "box") return { ...element, children: element.children.map(placeholder) };
  if (element.kind === "rgb-transfer" || element.kind === "spatial" || element.kind === "temporal"
    || element.kind === "blur" || element.kind === "border" || element.kind === "shadow") return { ...element, content: placeholder(element.content) };
  if (element.kind === "dissolve") return { ...element, outgoing: placeholder(element.outgoing), incoming: placeholder(element.incoming) };
  if (element.kind === "shader") return { ...element, inputs: element.inputs.map(entry => ({ ...entry, element: placeholder(entry.element) })) };
  if (element.kind === "canvas" && element.inputs !== undefined) {
    return { ...element, inputs: element.inputs.map(entry => ({ ...entry, element: placeholder(entry.element) })) };
  }
  return element;
}

/** A bounded, session-owned record compiler. Updates carry the changed elements, not another tree diff. */
export class HtmlPictureCompilation {
  #program: HtmlProgram;
  #rawCompositor: PictureCompositorDocument;
  readonly #elements = new Map<string, { element: HtmlPictureElement }>();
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
    const optimized = optimizePictureGraph({
      compositor: this.#rawCompositor,
      spans: rawProgram.document.spans,
      transfers: rawProgram.document.transfers,
      lutTables: rawProgram.document.lutTables,
      entries: rawProgram.document.entries,
      setups: rawProgram.document.setups,
      htmlNodes: rawProgram.document.nodes,
      styles: rawProgram.document.styles,
      artifacts: rawProgram.artifacts,
      videoSources: rawProgram.videoSources,
    });
    const baseDoc: Omit<HtmlPictureDocument, "segments"> = { ...rawProgram.document, compositor: optimized };
    const segments = computeHtmlPictureSegments({
      frameRate: rawProgram.frameRate, frameCount: rawProgram.frameCount, canvas: rawProgram.canvas,
      document: baseDoc, artifacts: rawProgram.artifacts, videoSources: rawProgram.videoSources,
    });
    const docTemporal = segments.reduce<PictureNodeTemporalMode>(
      (acc, seg) => joinPictureTemporalMode(acc, seg.temporal),
      "static",
    );
    this.#program = {
      ...rawProgram,
      document: { ...baseDoc, compositor: { ...optimized, temporal: docTemporal }, segments },
    };
    this.#tableCeiling = this.#program.document.transfers.length + this.#program.document.lutTables.length + maxAdditionalTables;
    const visit = (element: HtmlPictureElement) => {
      this.#elements.set(element.id, { element });
      if (element.kind === "rgb-transfer") {
        const compNode = this.#rawCompositor.nodes[htmlPictureElementId(element.id)];
        if (compNode?.kind === "rgb-transfer") {
          const users = this.#transferUsers.get(compNode.transfer) ?? new Set<string>();
          users.add(element.id);
          this.#transferUsers.set(compNode.transfer, users);
        }
      }
      this.#own(element, true);
      for (const child of elementChildren(element)) visit(child);
    };
    visit(input.root);
  }
  get program(): HtmlProgram { return this.#program; }

  #own(element: HtmlPictureElement, add: boolean): void {
    if (element.spans.length === 0) return;
    const dependencies = element.kind === "program" || element.kind === "canvas"
      ? element.program.dependencies ?? []
      : element.kind === "shader" ? element.dependencies ?? [] : [];
    const resources = element.kind === "image" || element.kind === "video"
      ? [{ resource: element.resource, ...(element.kind === "image" ? { picture: element.picture } : {}) }]
      : dependencies.map(value => ({ resource: value.resource, ...(value.kind === "picture" ? { picture: value.picture } : {}) }));
    for (const { resource, picture } of resources) {
      const id = `artifact-${htmlPictureElementId(resourceKey(resource))}`;
      const owners = this.#artifactOwners.get(id) ?? new Map();
      if (add) owners.set(element.id, { spans: element.spans, resource, ...(picture === undefined ? {} : { picture }) }); else owners.delete(element.id);
      this.#artifactOwners.set(id, owners);
    }
    for (const dependency of dependencies) if (dependency.kind === "font") {
      const rule = fontRule(dependency, htmlArtifactUrl(`artifact-${htmlPictureElementId(resourceKey(dependency.resource))}`));
      const key = htmlPictureElementId(rule), owners = this.#fontOwners.get(key) ?? new Set();
      if (add) owners.add(element.id); else owners.delete(element.id);
      this.#fontOwners.set(key, owners);
    }
  }

  update(input: HtmlPictureProgramInput, replacements: ReadonlyMap<string, HtmlPictureElement>): HtmlProgram {
    const before = this.#input;
    try { const program = this.#update(input, replacements); this.#input = input; return program; }
    catch (error) { this.#reset(before); throw error; }
  }
  #update(input: HtmlPictureProgramInput, replacements: ReadonlyMap<string, HtmlPictureElement>): HtmlProgram {
    if (replacements.size === 0) return this.#program;
    // Interned execution tables are compacted at a bounded maintenance boundary.
    if (this.#program.document.transfers.length + this.#program.document.lutTables.length > this.#tableCeiling) return this.#reset(input);
    const old = this.#program;
    let nodes = old.document.nodes, spans = old.document.spans, styles = old.document.styles, transforms = old.document.transforms;
    let compositorNodes = this.#rawCompositor.nodes;
    let entries = old.document.entries, transfers = old.document.transfers, lutTables = old.document.lutTables;
    let drawableVisualAssets = old.document.drawableVisualAssets;
    const artifacts = new Map(old.artifacts.map(value => [value.id, value]));
    const dirtyArtifacts = new Set<string>();
    const compiled: { element: HtmlPictureElement; previous: HtmlPictureElement; fragment: HtmlProgram }[] = [];
    for (const [id, element] of replacements) {
      const record = this.#elements.get(id);
      if (record === undefined || !["box", "program", "canvas", "rgb-transfer", "spatial", "temporal", "blur", "border", "shadow", "dissolve", "shader"].includes(element.kind)
        || record.element.kind !== element.kind
        || JSON.stringify(elementChildren(record.element).map(child => child.id)) !== JSON.stringify(elementChildren(element).map(child => child.id))) return this.#reset(input);
      if (element.kind === "program" && record.element.kind === "program"
        && (element.program.setup !== record.element.program.setup || element.sourceTimes !== record.element.sourceTimes
          || element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.animatedParams) !== JSON.stringify(record.element.animatedParams))) return this.#reset(input);
      if (element.kind === "canvas" && record.element.kind === "canvas"
        && (element.program.setup !== record.element.program.setup
          || element.program.prepare !== record.element.program.prepare
          || JSON.stringify(element.program.temporal) !== JSON.stringify(record.element.program.temporal)
          || element.sourceTimes !== record.element.sourceTimes
          || element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.animatedParams) !== JSON.stringify(record.element.animatedParams))) return this.#reset(input);
      if (element.kind === "rgb-transfer" && record.element.kind === "rgb-transfer"
        && (element.evaluate !== record.element.evaluate
          || element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.animatedParams) !== JSON.stringify(record.element.animatedParams))) return this.#reset(input);
      if (element.kind === "spatial" && record.element.kind === "spatial"
        && (element.spatial.evaluate !== record.element.spatial.evaluate
          || element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.spatial.animatedParams) !== JSON.stringify(record.element.spatial.animatedParams))) return this.#reset(input);
      if (element.kind === "path-mask" && record.element.kind === "path-mask"
        && (element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.pathMask) !== JSON.stringify(record.element.pathMask))) return this.#reset(input);
      if (element.kind === "blur" && record.element.kind === "blur"
        && (element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.blur.animatedParams) !== JSON.stringify(record.element.blur.animatedParams))) return this.#reset(input);
      if (element.kind === "border" && record.element.kind === "border"
        && (element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.border.animatedParams) !== JSON.stringify(record.element.border.animatedParams))) return this.#reset(input);
      if (element.kind === "shadow" && record.element.kind === "shadow"
        && (element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.shadow.animatedParams) !== JSON.stringify(record.element.shadow.animatedParams))) return this.#reset(input);
      if (element.kind === "dissolve" && record.element.kind === "dissolve"
        && element.controlPositions !== record.element.controlPositions) return this.#reset(input);
      if (element.kind === "shader" && record.element.kind === "shader"
        && (element.shader.evaluate !== record.element.shader.evaluate
          || element.controlPositions !== record.element.controlPositions
          || JSON.stringify(element.shader.animatedParams) !== JSON.stringify(record.element.shader.animatedParams)
          || JSON.stringify(element.shader.uniformBindings) !== JSON.stringify(record.element.shader.uniformBindings)
          || JSON.stringify(element.shader.passes.map(p => p.fragment)) !== JSON.stringify(record.element.shader.passes.map(p => p.fragment)))) return this.#reset(input);
      const fragment = compileHtmlPictureProgramInternal({ ...input, root: ownElement(element) }, false);
      compiled.push({ element, previous: record.element, fragment });
    }
    for (const { element, previous, fragment } of compiled) {
      const id = htmlPictureElementId(element.id);
      const node = fragment.document.nodes[id]!;
      let compNode = fragment.document.compositor.nodes[id]!;
      if (element.kind === "rgb-transfer" && compNode.kind === "rgb-transfer") {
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
          return update?.kind === "rgb-transfer" && update.transfer === element.transfer;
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
        users?.delete(element.id);
        const nextUsers = this.#transferUsers.get(index) ?? new Set<string>();
        nextUsers.add(element.id); this.#transferUsers.set(index, nextUsers);
      } else if (element.kind === "spatial" && compNode.kind === "spatial") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "spatial") {
          compNode = {
            ...compNode,
            ...(priorComp.evaluate === undefined ? {} : { evaluate: priorComp.evaluate }),
            ...(priorComp.controls === undefined ? {} : { controls: priorComp.controls }),
          };
        }
      } else if (element.kind === "blur" && compNode.kind === "blur") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "blur" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (element.kind === "border" && compNode.kind === "border") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "border" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (element.kind === "shadow" && compNode.kind === "shadow") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "shadow" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (element.kind === "dissolve" && compNode.kind === "dissolve") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "dissolve" && priorComp.controls !== undefined) {
          compNode = { ...compNode, controls: priorComp.controls };
        }
      } else if (element.kind === "shader" && compNode.kind === "shader") {
        const priorComp = this.#rawCompositor.nodes[id];
        if (priorComp?.kind === "shader") {
          compNode = {
            ...compNode,
            passes: compNode.passes.map((pass, idx) => ({ ...pass, shader: priorComp.passes[idx]!.shader })),
            ...(priorComp.evaluate === undefined ? {} : { evaluate: priorComp.evaluate }),
            ...(priorComp.controls === undefined ? {} : { controls: priorComp.controls }),
          };
        }
      }
      if (JSON.stringify(compNode) !== JSON.stringify(compositorNodes[id])) {
        compositorNodes = { ...compositorNodes, [id]: compNode };
      }
      if (node.html !== nodes[id]?.html) nodes = { ...nodes, [id]: node };
      const nodeSpans = fragment.document.spans[id];
      if (nodeSpans !== undefined && JSON.stringify(nodeSpans) !== JSON.stringify(spans[id])) {
        spans = { ...spans, [id]: nodeSpans };
      }
      const transform = fragment.document.transforms[id];
      if (transform !== transforms[id]) {
        const next = { ...transforms }; if (transform === undefined) delete next[id]; else next[id] = transform; transforms = next;
      }
      this.#own(previous, false); this.#own(element, true);
      const previousDeps = previous.kind === "program" || previous.kind === "canvas"
        ? previous.program.dependencies ?? []
        : previous.kind === "shader" ? previous.dependencies ?? [] : [];
      const previousFonts = previousDeps.flatMap(dependency =>
        dependency.kind === "font" ? [htmlPictureElementId(fontRule(dependency, htmlArtifactUrl(`artifact-${htmlPictureElementId(resourceKey(dependency.resource))}`)))] : []);
      for (const key of previousFonts) if (this.#fontOwners.get(key)?.size === 0 && styles[key] !== undefined) {
        const next = { ...styles }; delete next[key]; styles = next; this.#fontOwners.delete(key);
      }
      if (fragment.document.styles[id] === undefined && styles[id] !== undefined) {
        const next = { ...styles }; delete next[id]; styles = next;
      }
      for (const [key, css] of Object.entries(fragment.document.styles)) if (styles[key] !== css) styles = { ...styles, [key]: css };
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
          };
          const next = [...entries]; next[index] = replacement; entries = next;
        } else entries = [...entries, entry];
      } else if (entries.some(value => value.id === id)) {
        entries = entries.filter(value => value.id !== id);
      }
      const visual = fragment.document.drawableVisualAssets.find(value => value.id === id);
      if (visual !== undefined || drawableVisualAssets.some(value => value.id === id)) {
        drawableVisualAssets = [...drawableVisualAssets.filter(value => value.id !== id), ...(visual === undefined ? [] : [visual])];
      }
      for (const artifact of fragment.artifacts) { artifacts.set(artifact.id, artifact); dirtyArtifacts.add(artifact.id); }
      this.#elements.set(element.id, { element });
    }
    // A changed record can stop contributing to a still-shared resource's time coverage.
    for (const { previous } of compiled) {
      const dependencies = previous.kind === "program" || previous.kind === "canvas"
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
    const nextArtifacts = dirtyArtifacts.size ? [...artifacts.values()].sort((a, b) => resourceKey(a.resource).localeCompare(resourceKey(b.resource))) : old.artifacts;
    const nextRawCompositor: PictureCompositorDocument = { ...this.#rawCompositor, nodes: compositorNodes };
    const nextOptimizedCompositor = optimizePictureGraph({
      compositor: nextRawCompositor,
      spans,
      transfers,
      lutTables,
      entries,
      setups: old.document.setups,
      htmlNodes: nodes,
      styles,
      artifacts: nextArtifacts,
      videoSources: old.videoSources,
    });
    const baseNextDocument: Omit<HtmlPictureDocument, "segments"> = {
      ...old.document, nodes, spans, styles, transforms, entries, transfers, lutTables, drawableVisualAssets,
      compositor: nextOptimizedCompositor,
    };
    const segments = computeHtmlPictureSegments({
      frameRate: old.frameRate, frameCount: old.frameCount, canvas: old.canvas,
      document: baseNextDocument, artifacts: nextArtifacts, videoSources: old.videoSources,
    });
    const nextTemporal = segments.reduce<PictureNodeTemporalMode>(
      (acc, seg) => joinPictureTemporalMode(acc, seg.temporal),
      "static",
    );
    this.#rawCompositor = { ...nextRawCompositor, temporal: nextTemporal };
    this.#program = { ...old,
      artifacts: nextArtifacts,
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
    this.#elements.clear(); this.#artifactOwners.clear(); this.#fontOwners.clear(); this.#transferUsers.clear();
    for (const [id, value] of next.#elements) this.#elements.set(id, value);
    for (const [id, value] of next.#artifactOwners) this.#artifactOwners.set(id, value);
    for (const [id, value] of next.#fontOwners) this.#fontOwners.set(id, value);
    for (const [id, value] of next.#transferUsers) this.#transferUsers.set(id, value);
    this.#rawCompositor = next.#rawCompositor;
    this.#tableCeiling = next.#tableCeiling; this.#input = input; this.#program = next.program;
    return this.#program;
  }
}
