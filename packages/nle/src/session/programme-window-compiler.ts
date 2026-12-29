import {
  DEFAULT_PICTURE_OUTPUT_BACKGROUND,
  pictureElementId,
  shutterAngleToExactWire,
  temporalOperatorFrameRadius,
  type PictureNodeOverride,
  type PictureProgram,
  type PictureProgramState,
} from "@hypit/picture-program";
import { evenDimension, type MediaProxyProfile, type MediaResource } from "@hypit/media";
import type { ProjectFileReads, ProjectHost } from "@hypit/project";
import { exactTemporalZero, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import {
  findNlePictureStack,
  flattenNlePictureTracks,
  isNlePictureBackfaceCulled,
  isNlePictureSpace,
  isNlePictureStack,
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
  prepareNleCompilation,
  type NleCompilationCache,
  type NlePicturePlacementPart,
  type NleResolvedPictureProcessEffect,
  type PreparedNleCompilation,
} from "../delivery/index.js";
import {
  nleStudioPreviewTierScale,
  previewCanvasDimensions,
  type NleStudioPreviewTier,
  type ProgrammePictureSample,
} from "./programme-transport.js";
import type {
  NleStudioPlacementBinding,
  NleStudioProgrammePresentation,
  NleStudioProgrammeProjection,
  NleStudioProgrammeSourceRendition,
} from "./protocol.js";

/**
 * Window-scoped PictureProgram compilation, temporal demand estimation, placement binding
 * projection, interactive media rendition resolution, and synchronous Tier 0 live override
 * evaluation extracted from `NleStudioProgramme`.
 */

export type PictureWindow = {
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

export type ProgrammeEntry = {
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

export type ResolvedRenditions = {
  readonly sourceRenditions: Readonly<Record<string, NleStudioProgrammeSourceRendition>>;
};

export type TemporalDemandSpan = {
  readonly beforeFrames: number;
  readonly afterFrames: number;
};

/**
 * Scale a Composition canvas by a fixed monitor output tier: full is the Composition
 * canvas, half and quarter are exact fractions of it. Display scaling is the monitor's
 * job, so the tier never depends on how large the monitor happens to be. Delivery never
 * uses this.
 */
export function previewCanvas(
  source: { readonly width: number; readonly height: number },
  tier: NleStudioPreviewTier = "full",
) {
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

export function buildProgrammePresentation(
  value: ProgrammeEntry,
  program: PictureProgram,
  window: PictureWindow,
  tier: NleStudioPreviewTier,
  renditions: ResolvedRenditions,
  draft: boolean,
): NleStudioProgrammePresentation {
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
    width,
    height,
    background: program.canvas.background,
    fps: program.frameRate.numerator / program.frameRate.denominator,
    density: nleStudioPreviewTierScale[tier],
    draft,
    sourceRenditions: renditions.sourceRenditions,
    lookAhead,
    samples,
    placements,
    window: window.key,
    start: window.start,
    end: window.end,
    frameCount: window.frameCount,
  };
}

export function estimateTemporalDemandWindow(
  snapshot: NleProject,
  compositionId: string,
  rate: { readonly numerator: number; readonly denominator: number },
  observedDemand: ReadonlyMap<string, TemporalDemandSpan>,
): TemporalDemandSpan | undefined {
  let beforeFrames = 0;
  let afterFrames = 0;
  const visited = new Set<string>();
  const bump = (b: number, a: number): void => {
    if (b > beforeFrames) beforeFrames = b;
    if (a > afterFrames) afterFrames = a;
  };
  const observed = observedDemand.get(`${compositionId}@${rate.numerator}/${rate.denominator}`);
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

export function prepareWindowProgram(input: {
  readonly host: ProjectHost;
  readonly documentPath: string;
  readonly compilationCache: NleCompilationCache;
  readonly observedTemporalDemand: Map<string, TemporalDemandSpan>;
  readonly value: ProgrammeEntry;
  readonly window: PictureWindow;
  readonly onComplete: () => void;
}): Promise<PictureProgram> {
  const { host, documentPath, compilationCache, observedTemporalDemand, value, window, onComplete } = input;
  if (window.program !== undefined) return window.program;
  const { snapshot, rate, projection: { composition } } = value;
  const signal = AbortSignal.any([value.controller.signal, window.controller.signal]);
  // The endpoint sample closes playback velocity at the last presented frame. It is
  // preparation lookahead, not an additional frame in the window's visible coverage.
  const sampleEnd = Math.min(window.frameCount, window.end + 1);
  const baseFrames = Array.from({ length: sampleEnd - window.start }, (_, index) => window.start + index);
  const demandWindow = estimateTemporalDemandWindow(snapshot, composition, rate, observedTemporalDemand);
  const demandedMin = Math.max(0, window.start - (demandWindow?.beforeFrames ?? 0));
  const demandedMax = Math.min(window.frameCount - 1, (sampleEnd - 1) + (demandWindow?.afterFrames ?? 0));
  const demandCacheKey = `${composition}@${rate.numerator}/${rate.denominator}`;
  // Always compile against full Composition logical extent; preview tier scales sampling density at runtime.
  const canvas = previewCanvas(snapshot.compositions.find(entry => entry.id === composition)!.picture.canvas, "full");
  const pending = prepareNleCompilation({
    host,
    document: documentPath,
    snapshot,
    composition,
    signal,
    fileReads: value.files,
    pictureOnly: true,
    includeWarnings: false,
    pictureDemand: { frameRate: rate, frames: baseFrames, ...(demandWindow === undefined ? {} : { window: demandWindow }) },
    cache: compilationCache,
  }).then(async initialCompilation => {
    signal.throwIfAborted();
    let compilation = initialCompilation;
    const discovered = compilation.temporalSupportRadius(rate);
    if (discovered.back > 0 || discovered.fwd > 0) {
      observedTemporalDemand.set(demandCacheKey, {
        beforeFrames: Math.min(600, discovered.back),
        afterFrames: Math.min(600, discovered.fwd),
      });
    } else {
      observedTemporalDemand.delete(demandCacheKey);
    }
    let supportFrames = compilation.expandTemporalFrames(rate, baseFrames);
    const needsWiderDemand = supportFrames.length > 0
      && (supportFrames[0]! < demandedMin || supportFrames[supportFrames.length - 1]! > demandedMax);
    if (needsWiderDemand) {
      compilation = await prepareNleCompilation({
        host,
        document: documentPath,
        snapshot,
        composition,
        signal,
        fileReads: value.files,
        pictureOnly: true,
        includeWarnings: false,
        pictureDemand: { frameRate: rate, frames: supportFrames },
        cache: compilationCache,
      });
      signal.throwIfAborted();
      const refined = compilation.temporalSupportRadius(rate);
      if (refined.back > 0 || refined.fwd > 0) {
        observedTemporalDemand.set(demandCacheKey, {
          beforeFrames: Math.min(600, refined.back),
          afterFrames: Math.min(600, refined.fwd),
        });
      } else {
        observedTemporalDemand.delete(demandCacheKey);
      }
      supportFrames = compilation.expandTemporalFrames(rate, baseFrames);
    }
    window.prepared = compilation;
    window.placementElements.clear();
    const compiled = compilation.compilePicture({
      frameRate: rate,
      frames: supportFrames,
      canvas,
      onItemPlacement(part, element) {
        const elements = window.placementElements.get(part.item) ?? [];
        elements.push({ ...part, element });
        window.placementElements.set(part.item, elements);
      },
    });
    window.compiledProgram = compiled;
    return compiled;
  }).catch(error => {
    if (window.program === pending) delete window.program;
    throw error;
  }).finally(onComplete);
  window.program = pending;
  return pending;
}

export async function resolveWindowRenditions(input: {
  readonly host: ProjectHost;
  readonly value: ProgrammeEntry;
  readonly program: PictureProgram;
  readonly window: PictureWindow;
  readonly leaseResource: (window: PictureWindow, resource: MediaResource) => string;
}): Promise<ResolvedRenditions> {
  const { host, value, program, window, leaseResource } = input;
  const renditions = host.assets.renditions;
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
        url: leaseResource(window, source.resource),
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
        url: leaseResource(window, resolved.resource),
        transport: resolved.transport,
        streamIndex: resolved.streamIndex,
        presentationStart: resolved.presentationStart,
        interpretation: resolved.interpretation,
        ...(resolved.packedAlpha === undefined ? {} : { packedAlpha: resolved.packedAlpha }),
        ...(resolved.origin === "proxy" ? { proxy: true } : {}),
      };
    } else {
      sourceRenditions[source.id] = {
        url: leaseResource(window, source.resource),
        transport: "container-stream",
        streamIndex: source.streamIndex,
        presentationStart: source.presentationStart,
        interpretation: source.interpretation,
      };
    }
  }
  return { sourceRenditions };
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

/**
 * Synchronously evaluate single-operator Inspector edits into pure GPU `PictureNodeOverride[]`
 * against a compiled preview window without allocating a new Programme generation or recompiling.
 */
export function evaluateLiveOverridesForWindow(
  baseline: ProgrammeEntry,
  window: PictureWindow,
  candidateProject: NleProject,
  compositionId: string,
  edits: readonly NleDraftEdit[],
): { readonly generation: string; readonly overrides: readonly PictureNodeOverride[] } | undefined {
  if (baseline.projection.composition !== compositionId) return undefined;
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
      const beforeResolved = resolveNleProcess(baseline.snapshot, beforeProc);
      const afterResolved = resolveNleProcess(candidateProject, afterProc);
      if (JSON.stringify(beforeResolved.parameters) === JSON.stringify(afterResolved.parameters)) continue;
      if (!afterProc.enabled) continue;
      const procParts = parts.filter(part => part.kind === "process" && part.process === afterProc.id);
      const nodeIds = [...new Set(procParts.map(part => pictureElementId(part.element)))];
      if (nodeIds.length === 0) return undefined;
      try {
        const beforeEffect = prepared.evaluatePictureOperator(baseline.snapshot, scopeFor(beforeProc), beforeProc);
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
    const beforeComp = baseline.snapshot.compositions.find(entry => entry.id === compositionId);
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
    return overrides === undefined ? undefined : { generation: baseline.projection.generation, overrides };
  }

  const itemId = edit.kind === "inspector.edit"
    ? edit.item
    : (edit.kind === "inspector.curve" || edit.kind === "inspector.wheel") && edit.target.kind === "item"
      ? edit.target.item
      : undefined;
  if (itemId === undefined) return undefined;
  const beforeItem = findPictureItemInComposition(baseline.snapshot, compositionId, itemId);
  const afterItem = findPictureItemInComposition(candidateProject, compositionId, itemId);
  if (beforeItem === undefined || afterItem === undefined || beforeItem.kind !== afterItem.kind) return undefined;
  if (JSON.stringify(stripItemProcesses(beforeItem)) !== JSON.stringify(stripItemProcesses(afterItem))) return undefined;
  const beforeProcs = beforeItem.kind === "adjust" ? beforeItem.processes : (beforeItem.picture.processes ?? []);
  const afterProcs = afterItem.kind === "adjust" ? afterItem.processes : (afterItem.picture.processes ?? []);
  const overrides = diffProcesses(afterItem.id, beforeProcs, afterProcs, () => afterItem);
  return overrides === undefined ? undefined : { generation: baseline.projection.generation, overrides };
}
