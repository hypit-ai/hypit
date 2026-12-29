import { NlePictureSamplingCache, type CachedPictureSubgraph } from "./picture-sampling-cache.js";
import { compilationGraphChanges } from "./graph-changes.js";
import { occurrenceParentRange } from "./occurrence.js";
import { pictureFramePositions, pictureRangeFrameSpan } from "./output.js";
import { pictureNodeSpatialDomains } from "./picture.js";
import { invertSpatialMap, type SpatialMap } from "./spatial.js";
import type { CompilationGraph, LoweredPictureTemporalProgram, NlePicturePlacementPart, PictureOccurrence } from "./types.js";
import {
  ZERO_TEMPORAL_SUPPORT,
  canvasSequentialPrerollFrames,
  compilePictureProgram,
  composeTemporalSupport,
  joinTemporalSupport,
  pictureElementId,
  pictureGraphNodeChildren,
  PictureCompilation,
  isPictureCanvasVisual,
  isPictureShaderVisual,
  motionBlurSamplesForQuality,
  shaderNodeTemporalSupport,
  shutterAngleToExactWire,
  temporalOperatorFrameRadius,
  totalTemporalBackFrames,
  type PictureCanvas,
  type PictureFrameRate,
  type PictureFrameSpan,
  type PictureGraphNode,
  type PictureProgramInput,
  type PictureReconstruction,
  type PictureTemporalProgram,
  type PictureProgram,
  type PictureRasterRequest,
  type PictureTimeMap,
  type PictureTimeMapStage,
  type TemporalSupportSpec,
} from "@hypit/picture-program";
import {
  addRational, ceilRational, compareExactTemporalValues, compareRational, createRationalTemporalMapEvaluator,
  exactTemporalRational, exactTemporalZero, exactTemporalFrameCount, multiplyRational, projectTemporalMapSample, rational, subtractExactTemporalValues, subtractRational,
  type ExactTemporalValue, type RationalTemporalMapEvaluation, type TemporalMap, type TemporalRange,
} from "@hypit/temporal/algebra";
import type { ResolvedMedia } from "@hypit/media";

function remapComponents(value: SpatialMap): readonly [number, number, number, number, number, number] {
  const transform = invertSpatialMap(value).transform;
  const source = value.source.region;
  const target = value.target.region;
  const x = transform.xx * source.x + transform.xy * source.y + transform.tx - target.x;
  const y = transform.yx * source.x + transform.yy * source.y + transform.ty - target.y;
  return [transform.xx, transform.yx, transform.xy, transform.yy, x, y];
}

function remapMatrix(value: SpatialMap): readonly [number, number, number, number, number, number, number, number, number, number, number, number, number, number, number, number] {
  const [a, b, c, d, x, y] = remapComponents(value);
  return [a, b, 0, 0, c, d, 0, 0, 0, 0, 1, 0, x, y, 0, 1];
}

function activeSpans(active: readonly { readonly frame: number }[]): readonly { readonly startFrame: number; readonly endFrameExclusive: number }[] {
  const spans: { startFrame: number; endFrameExclusive: number }[] = [];
  for (const { frame } of active) {
    const previous = spans.at(-1);
    if (previous?.endFrameExclusive === frame) previous.endFrameExclusive += 1;
    else spans.push({ startFrame: frame, endFrameExclusive: frame + 1 });
  }
  return spans;
}

function mergeFrameSpans(values: readonly PictureFrameSpan[]): readonly PictureFrameSpan[] {
  if (values.length <= 1) return values;
  const result: { startFrame: number; endFrameExclusive: number }[] = [];
  for (const span of [...values].sort((left, right) => left.startFrame - right.startFrame
    || left.endFrameExclusive - right.endFrameExclusive)) {
    const previous = result.at(-1);
    if (previous !== undefined && span.startFrame <= previous.endFrameExclusive) {
      previous.endFrameExclusive = Math.max(previous.endFrameExclusive, span.endFrameExclusive);
    } else result.push({ startFrame: span.startFrame, endFrameExclusive: span.endFrameExclusive });
  }
  return result;
}

type SampledFrame = RationalTemporalMapEvaluation & { readonly frame: number };
type CompositionScope = {
  readonly scope: string;
  readonly path: readonly string[];
  readonly stages: readonly PictureTimeMapStage[];
};

function bindTemporalProgram(
  temporal: LoweredPictureTemporalProgram,
  quality: PictureRasterRequest["quality"] = "standard",
): PictureTemporalProgram {
  if ("samples" in temporal) return temporal;
  const { shutterAngle, ...program } = temporal;
  return {
    ...program,
    span: { kind: "frame", frames: shutterAngleToExactWire(shutterAngle) },
    samples: motionBlurSamplesForQuality(quality),
  };
}

function intersectSpans(left: readonly PictureFrameSpan[], right: readonly PictureFrameSpan[]): readonly PictureFrameSpan[] {
  const result: PictureFrameSpan[] = [];
  let a = 0, b = 0;
  while (a < left.length && b < right.length) {
    const first = left[a]!, second = right[b]!;
    const startFrame = Math.max(first.startFrame, second.startFrame);
    const endFrameExclusive = Math.min(first.endFrameExclusive, second.endFrameExclusive);
    if (startFrame < endFrameExclusive) result.push({ startFrame, endFrameExclusive });
    if (first.endFrameExclusive <= second.endFrameExclusive) a++;
    else b++;
  }
  return result;
}

function framesInSpans<T extends { readonly frame: number }>(frames: readonly T[], spans: readonly PictureFrameSpan[]): T[] {
  let index = 0;
  return frames.filter(({ frame }) => {
    while (index < spans.length && frame >= spans[index]!.endFrameExclusive) index++;
    return index < spans.length && frame >= spans[index]!.startFrame;
  });
}

type PictureBinding = { readonly path: readonly string[]; readonly node: string; readonly occurrence?: string };
type PictureTemplate = {
  readonly compilation: PictureCompilation;
  readonly sampling: NlePictureSamplingCache;
  readonly graph: CompilationGraph;
  readonly input: PictureProgramInput;
  readonly dependencies: ReadonlyMap<string, readonly string[]>;
  readonly bindings: ReadonlyMap<string, PictureBinding>;
  readonly placements: readonly { readonly part: NlePicturePlacementPart; readonly element: string }[];
};

/** Retain the exact sampling/layout plan while only contribution values change. */
export class NlePictureCompilationCache {
  readonly templates = new Map<string, PictureTemplate>();
  clear(): void { this.templates.clear(); }
}

function indexTemplate(graph: CompilationGraph, input: PictureProgramInput, bindings: ReadonlyMap<string, PictureBinding>,
  placements: PictureTemplate["placements"], sampling: NlePictureSamplingCache): PictureTemplate {
  const liveIds = new Set(Object.keys(input.nodes));
  sampling.retain(liveIds);
  bindings = new Map([...bindings].filter(([id]) => liveIds.has(id)));
  placements = [...new Map(placements.filter(({ element }) => liveIds.has(element)).map(entry => [
    JSON.stringify([entry.element, entry.part.kind, entry.part.item, entry.part.kind === "process" ? entry.part.process : null]),
    entry,
  ])).values()];
  const dependencies = new Map<string, string[]>();
  for (const [id, binding] of bindings) {
    const key = JSON.stringify([binding.path, binding.occurrence === undefined ? "node" : "occurrence", binding.occurrence ?? binding.node]);
    const consumers = dependencies.get(key) ?? []; consumers.push(id); dependencies.set(key, consumers);
  }
  return { compilation: new PictureCompilation(input), sampling, graph, input, bindings, placements, dependencies };
}

function shaderShape(s: {
  evaluate?: string;
  passes: readonly {
    id: string;
    kind?: string;
    fragment?: string;
    inputs?: unknown;
    samplers?: unknown;
    uniforms?: unknown;
    scale?: unknown;
    outset?: unknown;
    precision?: string;
    mipmapped?: boolean;
  }[];
  temporalInputs?: unknown;
  aovInputs?: unknown;
  feedback?: unknown;
  inputMargin?: unknown;
  bypassWhen?: unknown;
  optionalInputs?: unknown;
  resources?: unknown;
  spatial?: unknown;
  animatedParams?: unknown;
  uniformBindings?: unknown;
  precision?: string;
  workingColorSpace?: string;
  inputEncodings?: unknown;
}) {
  return {
    evaluate: s.evaluate,
    passes: s.passes.map(p => [
      p.id,
      p.kind ?? "fragment",
      p.fragment,
      p.inputs,
      p.samplers,
      p.uniforms,
      p.scale,
      p.outset,
      p.precision,
      p.mipmapped,
    ]),
    temporalInputs: s.temporalInputs,
    aovInputs: s.aovInputs,
    feedback: s.feedback,
    inputMargin: s.inputMargin,
    bypassWhen: s.bypassWhen,
    optionalInputs: s.optionalInputs,
    resources: s.resources,
    spatial: s.spatial,
    animatedParams: s.animatedParams,
    uniformBindings: s.uniformBindings,
    precision: s.precision,
    workingColorSpace: s.workingColorSpace,
    inputEncodings: s.inputEncodings,
  };
}

function visualShape(visual: import("@hypit/picture-program").PictureContentVisual): unknown {
  if (isPictureCanvasVisual(visual)) {
    return {
      kind: "canvas",
      temporal: visual.temporal,
      outset: visual.outset,
      dependencies: visual.dependencies,
    };
  }
  if (isPictureShaderVisual(visual)) {
    return {
      kind: "shader",
      ...shaderShape(visual.shader),
      dependencies: visual.dependencies,
    };
  }
  return visual;
}

function occurrenceShape(occ: import("./types.js").PictureOccurrence | undefined): string | undefined {
  if (occ === undefined) return undefined;
  return JSON.stringify({
    ...occ,
    content: occ.content.kind === "visual"
      ? { kind: "visual", visual: visualShape(occ.content.visual) }
      : occ.content,
  });
}

function nodeShape(node: import("./types.js").PictureNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  switch (node.kind) {
    case "composition": {
      const { child: _child, ...rest } = node;
      return JSON.stringify(rest);
    }
    case "rgb-transfer": {
      const { transfer: _transfer, ...rest } = node;
      return JSON.stringify(rest);
    }
    case "spatial": {
      const s = node.spatial;
      return JSON.stringify({
        ...node,
        spatial: {
          builtinEvaluator: s.builtinEvaluator,
          evaluate: s.evaluate,
          clipRadiusParam: s.clipRadiusParam,
          animatedParams: s.animatedParams,
        },
      });
    }
    case "blur":
      return JSON.stringify({
        ...node,
        blur: { radiusParam: node.blur.radiusParam, animatedParams: node.blur.animatedParams },
      });
    case "border":
      return JSON.stringify({
        ...node,
        border: { widthParam: node.border.widthParam, colorParam: node.border.colorParam, animatedParams: node.border.animatedParams },
      });
    case "shadow":
      return JSON.stringify({
        ...node,
        shadow: {
          outset: node.shadow.outset,
          colorParam: node.shadow.colorParam,
          opacityParam: node.shadow.opacityParam,
          offsetParam: node.shadow.offsetParam,
          offsetXParam: node.shadow.offsetXParam,
          offsetYParam: node.shadow.offsetYParam,
          blurParam: node.shadow.blurParam,
          animatedParams: node.shadow.animatedParams,
        },
      });
    case "dissolve":
      return JSON.stringify({
        ...node,
        dissolve: { kind: "dissolve", animatedParams: node.dissolve.animatedParams },
      });
    case "shader":
      return JSON.stringify({ ...node, shader: shaderShape(node.shader) });
    case "canvas":
      return JSON.stringify({ ...node, visual: visualShape(node.visual) });
    case "remap":
      return JSON.stringify({
        ...node,
        mapping: { ...node.mapping, transform: { ...node.mapping.transform, tx: 0, ty: 0 } },
      });
    default:
      return JSON.stringify(node);
  }
}

/** Follow the revision journal, checking only changed records and their enclosing Composition edges. */
function changedBindings(before: CompilationGraph, next: CompilationGraph, path: readonly string[], changed: Set<string>): boolean {
  if (before === next) return true;
  const nodes = new Set<string>(), occurrences = new Set<string>();
  let cursor = next;
  for (let count = 0; cursor !== before && count < 256; count++) {
    const delta = compilationGraphChanges(cursor);
    if (delta === undefined || delta.placements) return false;
    for (const id of delta.nodes) nodes.add(id);
    for (const id of delta.occurrences) occurrences.add(id);
    cursor = delta.previous;
  }
  if (cursor !== before) return false;
  for (const id of nodes) {
    const old = before.picture?.nodes[id], value = next.picture?.nodes[id];
    if (nodeShape(old) !== nodeShape(value)) return false;
    if (old?.kind === "composition" && value?.kind === "composition") {
      if (!changedBindings(old.child, value.child, [...path, id], changed)) return false;
    } else changed.add(JSON.stringify([path, "node", id]));
  }
  for (const id of occurrences) {
    if (occurrenceShape(before.picture?.occurrences[id]) !== occurrenceShape(next.picture?.occurrences[id])) return false;
    changed.add(JSON.stringify([path, "occurrence", id]));
  }
  return true;
}

function refreshPicture(
  template: PictureTemplate,
  graph: CompilationGraph,
  quality: PictureRasterRequest["quality"] | undefined,
): PictureTemplate | undefined {
  const changed = new Set<string>();
  if (!changedBindings(template.graph, graph, [], changed)) return undefined;
  const replacements = new Map<string, PictureGraphNode>();
  for (const key of changed) for (const id of template.dependencies.get(key) ?? []) {
    const binding = template.bindings.get(id)!;
    let selected = graph;
    for (const seg of binding.path) selected = (selected.picture!.nodes[seg]! as Extract<import("./types.js").PictureNode, { kind: "composition" }>).child;
    const node = selected.picture!.nodes[binding.node]!;
    const existing = template.input.nodes[id]!;
    if (node.kind === "use") {
      const content = selected.picture!.occurrences[node.occurrence]!.content;
      if (content.kind !== "visual") return undefined;
      if (isPictureShaderVisual(content.visual) && existing.kind === "shader") {
        const shader = node.animatedParams === undefined
          ? content.visual.shader
          : { ...content.visual.shader, animatedParams: { ...node.animatedParams, ...(content.visual.shader.animatedParams ?? {}) } };
        replacements.set(id, {
          ...existing,
          shader,
          ...(content.visual.dependencies === undefined ? {} : { dependencies: content.visual.dependencies }),
        });
      } else if (isPictureCanvasVisual(content.visual) && existing.kind === "canvas") {
        replacements.set(id, {
          ...existing,
          program: content.visual,
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        });
      } else {
        return undefined;
      }
    } else if (node.kind === "rgb-transfer" && existing.kind === "rgb-transfer") replacements.set(id, { ...existing, transfer: node.transfer });
    else if (node.kind === "spatial" && existing.kind === "spatial") replacements.set(id, { ...existing, spatial: node.spatial });
    else if (node.kind === "blur" && existing.kind === "blur") replacements.set(id, { ...existing, blur: node.blur });
    else if (node.kind === "border" && existing.kind === "border") replacements.set(id, { ...existing, border: node.border });
    else if (node.kind === "shadow" && existing.kind === "shadow") replacements.set(id, { ...existing, shadow: node.shadow });
    else if (node.kind === "dissolve" && existing.kind === "dissolve") replacements.set(id, { ...existing, dissolve: node.dissolve });
    else if (node.kind === "shader" && existing.kind === "shader") replacements.set(id, { ...existing, shader: node.shader });
    else if (node.kind === "canvas" && existing.kind === "canvas") {
      replacements.set(id, {
        ...existing,
        program: node.visual,
        ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
      });
    }
    else if (node.kind === "remap" && existing.kind === "remap") replacements.set(id, { ...existing, matrix: remapMatrix(node.mapping) });
  }
  const nextNodes: Record<string, PictureGraphNode> = { ...template.input.nodes };
  for (const [id, node] of replacements) nextNodes[id] = node;
  const input: PictureProgramInput = { ...template.input, nodes: nextNodes };
  template.compilation.update(input, replacements);
  template.sampling.begin(graph);
  return { ...template, graph, input };
}

/** Compute the maximum backward/forward temporal support (in output frames) across a CompilationGraph. */
export function temporalSupportFrameRadius(
  program: CompilationGraph,
  frameRate: PictureFrameRate,
): { readonly back: number; readonly fwd: number } {
  if (program.picture === undefined) return { back: 0, fwd: 0 };
  const visitGraph = (graphProgram: CompilationGraph): TemporalSupportSpec => {
    const graph = graphProgram.picture;
    if (graph === undefined) return ZERO_TEMPORAL_SUPPORT;
    const memo = new Map<string, TemporalSupportSpec>();
    const visitNode = (nodeId: string): TemporalSupportSpec => {
      const cached = memo.get(nodeId);
      if (cached !== undefined) return cached;
      // Cycle guard in case of malformed graph.
      memo.set(nodeId, ZERO_TEMPORAL_SUPPORT);
      const node = graph.nodes[nodeId];
      if (node === undefined) return ZERO_TEMPORAL_SUPPORT;
      let support: TemporalSupportSpec = ZERO_TEMPORAL_SUPPORT;
      switch (node.kind) {
        case "temporal":
          support = composeTemporalSupport(
            temporalOperatorFrameRadius({ kind: "temporal", ...node.temporal }, frameRate),
            visitNode(node.input),
          );
          break;
        case "composition":
          // Child temporal operators are lowered directly onto the parent's output ProgrammeFrame clock.
          support = visitGraph(node.child);
          break;
        case "use": {
          const content = graph.occurrences[node.occurrence]?.content;
          if (content?.kind === "visual") {
            if (isPictureCanvasVisual(content.visual)) {
              const prerollBack = canvasSequentialPrerollFrames(content.visual.temporal, frameRate);
              if (prerollBack > 0) support = { back: 0, fwd: 0, prerollBack };
            } else if (isPictureShaderVisual(content.visual)) {
              support = shaderNodeTemporalSupport(content.visual.shader, frameRate).self;
            }
          }
          break;
        }
        case "transparent":
        case "path-mask":
          break;
        case "over":
          for (const input of node.inputs) support = joinTemporalSupport(support, visitNode(input));
          break;
        case "alpha-mix":
          if (node.input !== undefined) support = joinTemporalSupport(support, visitNode(node.input));
          support = joinTemporalSupport(support, visitNode(node.effect));
          support = joinTemporalSupport(support, visitNode(node.matte));
          break;
        case "dissolve":
          support = joinTemporalSupport(visitNode(node.outgoing), visitNode(node.incoming));
          break;
        case "shader": {
          const shSupport = shaderNodeTemporalSupport(node.shader, frameRate);
          support = shSupport.self;
          for (const [inputName, inputId] of Object.entries(node.inputs)) {
            support = joinTemporalSupport(support, composeTemporalSupport(shSupport.forInput(inputName), visitNode(inputId)));
          }
          break;
        }
        case "canvas": {
          const prerollBack = canvasSequentialPrerollFrames(node.visual.temporal, frameRate);
          const selfSpec: TemporalSupportSpec = prerollBack > 0 ? { back: 0, fwd: 0, prerollBack } : ZERO_TEMPORAL_SUPPORT;
          support = selfSpec;
          for (const input of Object.values(node.inputs)) {
            support = joinTemporalSupport(support, composeTemporalSupport(selfSpec, visitNode(input)));
          }
          break;
        }
        case "space-3d":
          for (const input of Object.values(node.inputs)) support = joinTemporalSupport(support, visitNode(input));
          break;
        case "restrict":
        case "composite":
        case "crop":
        case "remap":
        case "blur":
        case "shadow":
        case "border":
        case "rgb-transfer":
        case "spatial":
        case "color-space-convert":
          support = visitNode(node.input);
          break;
        default: {
          const _exhaustive: never = node;
          return _exhaustive;
        }
      }
      memo.set(nodeId, support);
      return support;
    };
    return visitNode(graph.root);
  };
  const resolved = visitGraph(program);
  return { back: totalTemporalBackFrames(resolved), fwd: resolved.fwd };
}

/** Compute the minimal sorted global ProgrammeFrame set needed to evaluate temporal neighborhoods for `frames`. */
export function expandTemporalSupportFrames(
  program: CompilationGraph,
  frameRate: PictureFrameRate,
  frames: readonly number[],
): readonly number[] {
  if (frames.length === 0 || program.picture === undefined) return frames;
  const totalFrames = exactTemporalFrameCount(program.domain.duration, frameRate);
  if (!Number.isSafeInteger(totalFrames) || totalFrames <= 0) return frames;

  const radius = temporalSupportFrameRadius(program, frameRate);
  const padBack = Math.ceil(radius.back);
  const padFwd = Math.ceil(radius.fwd);
  if (padBack === 0 && padFwd === 0) return frames;

  const expanded = new Set<number>();
  for (const frame of frames) {
    const start = Math.max(0, frame - padBack);
    const end = Math.min(totalFrames - 1, frame + padFwd);
    for (let f = start; f <= end; f += 1) expanded.add(f);
  }
  return [...expanded].sort((a, b) => a - b);
}

export function compilePicture(
  program: CompilationGraph,
  output: { readonly frameRate: PictureFrameRate; readonly canvas: PictureCanvas;
    readonly quality?: PictureRasterRequest["quality"];
    readonly range?: TemporalRange; readonly frames?: readonly number[];
    readonly onItemPlacement?: (part: NlePicturePlacementPart, element: string) => void },
  cache?: NlePictureCompilationCache,
): PictureProgram {
  if (program.picture === undefined || program.pictureDomain === undefined) {
    throw new Error("Picture compilation requires Picture output.");
  }
  const { onItemPlacement: _callback, ...profile } = output;
  const key = JSON.stringify([
    program.id,
    program.picture.colorSpace ?? "srgb",
    program.picture.colorSpace === "linear-srgb" ? (program.picture.displayTransform ?? "standard") : "standard",
    profile,
    output.onItemPlacement !== undefined,
  ]);
  const previous = cache?.templates.get(key);
  const refreshed = previous === undefined ? undefined : refreshPicture(previous, program, output.quality);
  if (refreshed !== undefined) {
    for (const { part, element } of refreshed.placements) output.onItemPlacement?.(part, element);
    cache!.templates.delete(key);
    cache!.templates.set(key, refreshed);
    return refreshed.compilation.program;
  }
  const sampling = previous?.sampling ?? new NlePictureSamplingCache();
  sampling.begin(program);
  const bindings = new Map<string, PictureBinding>(previous?.bindings);
  const placementRecords = new Map<string, { part: NlePicturePlacementPart; element: string }[]>();
  for (const entry of previous?.placements ?? []) {
    const values = placementRecords.get(entry.element) ?? []; values.push(entry); placementRecords.set(entry.element, values);
  }
  const totalFrameCount = exactTemporalFrameCount(program.domain.duration, output.frameRate);
  if (!Number.isSafeInteger(totalFrameCount) || totalFrameCount <= 0) {
    throw new Error("Picture output frame count is invalid.");
  }
  let compileSpan: PictureFrameSpan | undefined;
  if (output.frames === undefined) {
    const requestedSpan = output.range === undefined
      ? { startFrame: 0, endFrameExclusive: totalFrameCount }
      : pictureRangeFrameSpan(program, output.frameRate, output.range);
    if (requestedSpan.startFrame > 0 || requestedSpan.endFrameExclusive < totalFrameCount) {
      const radius = temporalSupportFrameRadius(program, output.frameRate);
      compileSpan = {
        startFrame: Math.max(0, requestedSpan.startFrame - Math.ceil(radius.back)),
        endFrameExclusive: Math.min(totalFrameCount, requestedSpan.endFrameExclusive + Math.ceil(radius.fwd)),
      };
    } else {
      compileSpan = requestedSpan;
    }
  }
  const outputPositions = pictureFramePositions(program, output.frameRate, compileSpan, output.frames);
  if (outputPositions.length <= 0) {
    throw new Error("Picture output frame count is invalid.");
  }
  const rootPositions: readonly SampledFrame[] = outputPositions.map((position, index) => ({
    frame: output.frames === undefined ? compileSpan!.startFrame + index : output.frames[index]!,
    position: exactTemporalRational(position),
    sourceSide: "after",
  }));
  const { width, height } = program.pictureDomain.region;
  const scale = Math.min(output.canvas.width / width, output.canvas.height / height);
  const whole: readonly PictureFrameSpan[] = output.frames === undefined
    ? [compileSpan!]
    : activeSpans(rootPositions);
  const spatialDomains = new Map<CompilationGraph, ReturnType<typeof pictureNodeSpatialDomains>>();
  const outputNodes: Record<string, PictureGraphNode> = Object.create(null);
  const isSubgraphConsistent = (sub: CachedPictureSubgraph): boolean => {
    if (sub.nodes[sub.root] === undefined && outputNodes[sub.root] === undefined) return false;
    for (const [id, node] of Object.entries(sub.nodes)) {
      if (outputNodes[id] !== undefined) return false;
      for (const cid of pictureGraphNodeChildren(node)) {
        if (sub.nodes[cid] === undefined && outputNodes[cid] === undefined) return false;
      }
    }
    return true;
  };
  const commitSubgraph = (sub: CachedPictureSubgraph): void => {
    for (const [id, node] of Object.entries(sub.nodes)) outputNodes[id] = node;
  };
  const mergeVisibleInto = (targetId: string, visible: readonly PictureFrameSpan[]): void => {
    const existing = outputNodes[targetId];
    if (existing === undefined || visible.length === 0) return;
    const merged = mergeFrameSpans([...existing.spans, ...visible]);
    if (merged.length !== existing.spans.length
      || merged.some((span, idx) => span.startFrame !== existing.spans[idx]!.startFrame
        || span.endFrameExclusive !== existing.spans[idx]!.endFrameExclusive)) {
      outputNodes[targetId] = { ...existing, spans: merged };
    }
  };
  const sampledClock = (childProgram: CompilationGraph, positions: readonly SampledFrame[], parent?: CompositionScope) => {
    const program = childProgram;
    const graph = program.picture!;
    const rootScope = parent === undefined;
    const { scope = program.id, path = [], stages = [] } = parent ?? {};
    let domains = spatialDomains.get(program);
    if (domains === undefined) {
      domains = pictureNodeSpatialDomains(graph, program);
      spatialDomains.set(program, domains);
    }
    const localDomains = domains;
    const active = rootScope ? whole : activeSpans(positions);
    const notify = rootScope ? (part: NlePicturePlacementPart, element: string) => {
      const values = placementRecords.get(element) ?? [];
      values.push({ part, element }); placementRecords.set(element, values);
    } : undefined;
    const firstFrameAt = (time: ExactTemporalValue): number => {
      let low = 0;
      let high = outputPositions.length;
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (compareExactTemporalValues(outputPositions[middle]!, time) < 0) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    const framesForRange = (range: TemporalRange): readonly SampledFrame[] => {
      if (rootScope) return positions.slice(firstFrameAt(range.start), firstFrameAt(range.end));
      const start = exactTemporalRational(range.start);
      const end = exactTemporalRational(range.end);
      return positions.filter(sample => {
        const starts = compareRational(sample.position, start);
        const ends = compareRational(sample.position, end);
        return sample.sourceSide === "before" ? starts > 0 && ends <= 0 : starts >= 0 && ends < 0;
      });
    };
    const spansForRange = (range: TemporalRange): readonly PictureFrameSpan[] => {
      if (!rootScope) return activeSpans(framesForRange(range));
      const startIndex = firstFrameAt(range.start);
      const endIndex = firstFrameAt(range.end);
      if (output.frames === undefined) {
        return startIndex === endIndex
          ? []
          : [{ startFrame: compileSpan!.startFrame + startIndex, endFrameExclusive: compileSpan!.startFrame + endIndex }];
      }
      return activeSpans(positions.slice(startIndex, endIndex));
    };
    type PictureFrames = {
      readonly spans: readonly PictureFrameSpan[];
      readonly samples?: readonly SampledFrame[];
    };
    const occurrenceOffset = (occurrence: PictureOccurrence) =>
      subtractRational(exactTemporalRational(occurrence.placement.active.start), exactTemporalRational(occurrence.placement.start));
    const pictureReads = new Map<string, PictureFrames>();
    const readPicture = (occurrence: PictureOccurrence): PictureFrames => {
      const cached = pictureReads.get(occurrence.id);
      if (cached !== undefined) return cached;
      const activeFrames = framesForRange(occurrenceParentRange(occurrence));
      const picture = occurrence.picture!;
      if (picture.kind === "constant") {
        const read = { spans: activeSpans(activeFrames) };
        pictureReads.set(occurrence.id, read);
        return read;
      }
      const evaluate = createRationalTemporalMapEvaluator(picture.mapping);
      const offset = occurrenceOffset(occurrence);
      const samples = activeFrames.flatMap(at => {
        const sample = evaluate(addRational(at.position, offset), at.sourceSide);
        return sample === undefined ? [] : [{ ...sample, frame: at.frame }];
      });
      const read = { spans: activeSpans(samples), samples };
      pictureReads.set(occurrence.id, read);
      return read;
    };
    const mediaNode = (
      media: ResolvedMedia,
      assetPath: string | undefined,
      elementId: string,
      reference: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
      read: ReturnType<typeof readPicture>,
      reconstruction: PictureReconstruction | undefined,
      sourceTime?: PictureTimeMap,
    ): PictureGraphNode => {
      const picture = media.interpretation.picture;
      if (picture === undefined) throw new Error(`Media Picture ${elementId} has no selected stream.`);
      const { spans } = read;
      if (picture.kind === "constant") return {
        kind: "image",
        spans,
        reference,
        resource: media.resource,
        picture: picture.interpretation.picture,
      };
      const evaluateMedia = createRationalTemporalMapEvaluator(picture.map);
      const validFrames = (read.samples ?? []).filter(source => evaluateMedia(source.position, source.sourceSide) !== undefined);
      const mediaSpans = activeSpans(validFrames);
      const resolvedSourceTime: PictureTimeMap = sourceTime ?? { constant: exactTemporalZero() };
      return {
        kind: "video",
        ...(assetPath === undefined ? {} : { assetPath }),
        spans: mediaSpans,
        reference,
        resource: media.resource,
        streamIndex: picture.streamIndex,
        presentationStart: structuredClone(picture.presentationStart),
        interpretation: structuredClone(picture.interpretation),
        ...(picture.averageFrameRate === undefined ? {} : { sourceFrameRate: structuredClone(picture.averageFrameRate) }),
        ...(reconstruction === undefined ? {} : { reconstruction: structuredClone(reconstruction) }),
        sourceTime: resolvedSourceTime,
      };
    };
    const clockKey = JSON.stringify([positions, stages],
      (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value);
    const build = (nodeId: string, density: number, sharedNodes?: ReadonlyMap<string, string>,
      coverage: readonly PictureFrameSpan[] = active, branch = ""): CachedPictureSubgraph => {
      const node = graph.nodes[nodeId]!;
      const elementId = `${scope}/${branch}/${nodeId}`;
      const visible = node.kind === "restrict" ? intersectSpans(coverage, spansForRange(node.range)) : coverage;
      const sharedTarget = sharedNodes?.get(nodeId);
      if (sharedTarget !== undefined && visible.length > 0 && outputNodes[sharedTarget] !== undefined) {
        mergeVisibleInto(sharedTarget, visible);
        return { root: sharedTarget, nodes: {} };
      }
      if (outputNodes[elementId] !== undefined) {
        mergeVisibleInto(elementId, visible);
        return { root: elementId, nodes: {} };
      }
      const key = elementId;
      const context = JSON.stringify([density, [...(sharedNodes ?? [])], coverage]);
      const sampled = sampling.sample(
        program,
        nodeId,
        key,
        clockKey,
        context,
        () => buildSubgraph(nodeId, density, sharedNodes, coverage, branch),
        isSubgraphConsistent,
      );
      if (sampled.cached) commitSubgraph(sampled.value);
      return sampled.value;
    };
    const buildSubgraph = (nodeId: string, density: number, sharedNodes?: ReadonlyMap<string, string>,
      coverage: readonly PictureFrameSpan[] = active, branch = ""): CachedPictureSubgraph => {
      const node = graph.nodes[nodeId]!;
      const domain = localDomains.get(nodeId)!;
      const reference = { x: 0, y: 0, width: domain.region.width, height: domain.region.height };
      const elementId = `${scope}/${branch}/${nodeId}`;
      bindings.delete(elementId);
      placementRecords.delete(elementId);
      const localNodes: Record<string, PictureGraphNode> = Object.create(null);
      const emit = (id: string, value: PictureGraphNode): string => {
        localNodes[id] = value;
        outputNodes[id] = value;
        return id;
      };
      const collect = (sub: CachedPictureSubgraph): string => {
        for (const [id, value] of Object.entries(sub.nodes)) localNodes[id] = value;
        return sub.root;
      };
      const roleId = (role: string) => `${elementId}/${role}`;
      // Restrictions constrain all descendant work, including media reads and Component clocks.
      // Expanding the complete input under every timed branch multiplies the scene at each Adjust.
      const visible = node.kind === "restrict" ? intersectSpans(coverage, spansForRange(node.range)) : coverage;
      if (visible.length === 0) {
        return { root: emit(elementId, { kind: "box", spans: [], reference, children: [] }), nodes: localNodes };
      }
      const child = (input: string, childDensity = density): string =>
        collect(build(input, childDensity, sharedNodes, visible, node.kind === "restrict" ? `${branch}/${nodeId}` : branch));
      const part = graph.placements?.[nodeId];
      if (part !== undefined) notify?.(part, elementId);
      if (node.kind === "transparent") {
        return { root: emit(elementId, { kind: "box", spans: [], reference, children: [] }), nodes: localNodes };
      }
      if (node.kind === "composition") {
        const evaluate = createRationalTemporalMapEvaluator(node.mapping);
        const start = exactTemporalRational(node.start);
        const samples = framesInSpans(positions, visible).flatMap(at => {
          const sample = evaluate(subtractRational(at.position, start), at.sourceSide);
          return sample === undefined ? [] : [{ ...sample, frame: at.frame }];
        });
        const spans = activeSpans(samples);
        const shift = compareExactTemporalValues(node.start, exactTemporalZero()) === 0
          ? undefined
          : subtractExactTemporalValues(exactTemporalZero(), node.start);
        const childStages: readonly PictureTimeMapStage[] = [
          ...stages,
          ...node.mapping.stages.map((stage, idx) => ({
            ...(idx === 0 && shift !== undefined ? { shift } : {}),
            pieces: stage.pieces,
            ...(stage.posterize === undefined ? {} : { posterize: structuredClone(stage.posterize) }),
          })),
        ];
        const childRoot = spans.length === 0 ? undefined : collect(sampledClock(node.child, samples, {
          scope: elementId, path: [...path, nodeId], stages: childStages,
        })(density));
        return {
          root: emit(elementId, {
            kind: "box", spans, reference, isolate: true, clip: true,
            children: childRoot === undefined ? [] : [childRoot],
          }),
          nodes: localNodes,
        };
      }
      const visiblePicture = (occurrence: PictureOccurrence): PictureFrames => {
        const read = readPicture(occurrence);
        return {
          spans: intersectSpans(read.spans, visible),
          ...(read.samples === undefined ? {} : { samples: framesInSpans(read.samples, visible) }),
        };
      };
      const sourceTimeFor = (occurrence: PictureOccurrence): PictureTimeMap => {
        if (occurrence.picture.kind === "constant") return { constant: exactTemporalZero() };
        return {
          stages: [
            ...stages,
            {
              pieces: [{
                target: occurrenceParentRange(occurrence),
                sourceAtStart: occurrence.placement.active.start,
                rate: { numerator: 1, denominator: 1 },
              }],
            },
            ...occurrence.picture.mapping.stages.map(stage => ({
              pieces: stage.pieces,
              ...(stage.posterize === undefined ? {} : { posterize: structuredClone(stage.posterize) }),
            })),
          ],
        };
      };
      const controlsFor = (controlMappings?: Readonly<Record<string, TemporalMap>>): Readonly<Record<string, PictureTimeMap>> | undefined => {
        if (controlMappings === undefined) return undefined;
        const entries = Object.entries(controlMappings);
        if (entries.length === 0) return undefined;
        return Object.fromEntries(entries.map(([name, mapping]) => [
          name,
          {
            stages: [
              ...stages,
              ...mapping.stages.map(stage => ({
                pieces: stage.pieces,
                ...(stage.posterize === undefined ? {} : { posterize: structuredClone(stage.posterize) }),
              })),
            ],
          },
        ]));
      };
      if (node.kind === "use") {
        const occurrence = graph.occurrences[node.occurrence]!;
        const { content, picture } = occurrence;
        const read = visiblePicture(occurrence);
        if (content.kind === "media") {
          const mediaPicture = content.media.interpretation.picture;
          let videoSourceTime: PictureTimeMap | undefined;
          if (mediaPicture?.kind === "signal") {
            const base = sourceTimeFor(occurrence);
            if ("stages" in base) {
              videoSourceTime = {
                stages: [
                  ...base.stages,
                  ...mediaPicture.map.stages.map(stage => ({
                    pieces: stage.pieces,
                    ...(stage.posterize === undefined ? {} : { posterize: structuredClone(stage.posterize) }),
                  })),
                ],
              };
            } else {
              const evalMedia = createRationalTemporalMapEvaluator(mediaPicture.map);
              const resolved = evalMedia(exactTemporalRational(base.constant), "after");
              videoSourceTime = {
                constant: resolved === undefined
                  ? exactTemporalZero()
                  : projectTemporalMapSample(resolved, mediaPicture.presentationStart.timeBase).position,
              };
            }
          }
          return {
            root: emit(elementId, mediaNode(content.media, content.assetPath, elementId, reference, read,
              picture.kind === "signal" ? picture.reconstruction : undefined, videoSourceTime)),
            nodes: localNodes,
          };
        }
        bindings.set(elementId, { path, node: nodeId, occurrence: occurrence.id });
        const controls = controlsFor(node.controlMappings);
        if (isPictureCanvasVisual(content.visual)) {
          return {
            root: emit(elementId, {
              kind: "canvas",
              spans: read.spans,
              reference,
              program: content.visual,
              sourceTime: sourceTimeFor(occurrence),
              ...(controls === undefined ? {} : { controls }),
              ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
            }),
            nodes: localNodes,
          };
        }
        if (isPictureShaderVisual(content.visual)) {
          const shader = node.animatedParams === undefined
            ? content.visual.shader
            : { ...content.visual.shader, animatedParams: { ...node.animatedParams, ...(content.visual.shader.animatedParams ?? {}) } };
          return {
            root: emit(elementId, {
              kind: "shader",
              spans: read.spans,
              reference,
              inputs: {},
              shader,
              sourceTime: sourceTimeFor(occurrence),
              ...(controls === undefined ? {} : { controls }),
              ...(content.visual.dependencies === undefined ? {} : { dependencies: content.visual.dependencies }),
            }),
            nodes: localNodes,
          };
        }
        throw new Error(`Unsupported Picture visual content for occurrence ${occurrence.id}.`);
      }
      if (node.kind === "over") {
        return {
          root: emit(elementId, {
            kind: "box", spans: visible, reference,
            ...(node.isolate ? { isolate: true } : {}),
            children: node.inputs.map(input => child(input)),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "restrict") {
        return {
          root: emit(elementId, { kind: "box", spans: visible, reference, children: [child(node.input)] }),
          nodes: localNodes,
        };
      }
      if (node.kind === "composite") {
        return {
          root: emit(elementId, {
            kind: "box", spans: visible, reference,
            ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
            ...(node.blendMode === undefined ? {} : { blendMode: node.blendMode }),
            children: [child(node.input)],
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "crop") {
        return {
          root: emit(elementId, {
            kind: "crop",
            spans: visible,
            reference,
            input: child(node.input),
            rect: {
              x: node.region.x - domain.region.x,
              y: node.region.y - domain.region.y,
              width: node.region.width,
              height: node.region.height,
            },
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "remap") {
        bindings.set(elementId, { path, node: nodeId });
        const { xx, xy, yx, yy } = invertSpatialMap(node.mapping).transform;
        const sourceDensity = density * Math.max(Math.hypot(xx, yx), Math.hypot(xy, yy));
        return {
          root: emit(elementId, {
            kind: "remap",
            spans: visible,
            reference,
            input: child(node.input, sourceDensity),
            matrix: remapMatrix(node.mapping),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "rgb-transfer") {
        bindings.set(elementId, { path, node: nodeId });
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "rgb-transfer", spans: visible, reference, input: child(node.input), transfer: node.transfer,
            ...(node.builtinEvaluator === undefined ? {} : { builtinEvaluator: node.builtinEvaluator }),
            ...(node.animatedStages === undefined ? {} : { animatedStages: node.animatedStages }),
            ...(node.evaluate === undefined ? {} : { evaluate: node.evaluate }),
            ...(node.data === undefined ? {} : { data: node.data }),
            ...(controls === undefined ? {} : { controls }),
            ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "alpha-mix") {
        const controls = controlsFor(node.controlMappings);
        const spans = node.ranges === undefined
          ? visible
          : intersectSpans(visible, node.ranges.flatMap(spansForRange).sort((left, right) => left.startFrame - right.startFrame));
        if (node.input === undefined) {
          if (spans.length === 0) {
            return { root: emit(elementId, { kind: "box", spans: [], reference, children: [] }), nodes: localNodes };
          }
          const effect = child(node.effect);
          const matte = collect(build(node.matte, density, sharedNodes, spans, roleId("matte")));
          return {
            root: emit(elementId, {
              kind: "alpha-mix", spans, reference, effect, matte,
              ...(node.mode === undefined ? {} : { mode: node.mode }),
              ...(node.invert ? { invert: true } : {}),
              ...(node.feather === undefined ? {} : { feather: node.feather }),
              ...(node.featherParam === undefined ? {} : { featherParam: node.featherParam }),
              ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
              ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
              ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
              ...(controls === undefined ? {} : { controls }),
              ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
            }),
            nodes: localNodes,
          };
        }
        const content = child(node.input);
        if (spans.length === 0) return { root: content, nodes: localNodes };
        const effectInputs = new Map(sharedNodes).set(node.input, content);
        const effectChild = collect(build(node.effect, density, effectInputs, spans, roleId("effect")));
        const matteChild = collect(build(node.matte, density, sharedNodes, spans, roleId("matte")));
        const effect = emit(roleId("effect-window"), { kind: "box", spans, reference, children: [effectChild] });
        const matte = emit(roleId("matte-window"), { kind: "box", spans, reference, children: [matteChild] });
        return {
          root: emit(elementId, {
            kind: "alpha-mix", spans: visible, reference, content, effect, matte,
            ...(node.mode === undefined ? {} : { mode: node.mode }),
            ...(node.invert ? { invert: true } : {}),
            ...(node.feather === undefined ? {} : { feather: node.feather }),
            ...(node.featherParam === undefined ? {} : { featherParam: node.featherParam }),
            ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
            ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
            ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
            ...(controls === undefined ? {} : { controls }),
            ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "blur") {
        bindings.set(elementId, { path, node: nodeId });
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "blur", spans: visible, reference,
            input: child(node.input), blur: node.blur,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "border") {
        bindings.set(elementId, { path, node: nodeId });
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "border", spans: visible, reference,
            input: child(node.input), border: node.border,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "shadow") {
        bindings.set(elementId, { path, node: nodeId });
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "shadow", spans: visible, reference,
            input: child(node.input), shadow: node.shadow,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "dissolve") {
        bindings.set(elementId, { path, node: nodeId });
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "dissolve", spans: visible, reference,
            outgoing: child(node.outgoing), incoming: child(node.incoming), dissolve: node.dissolve,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "color-space-convert") {
        return {
          root: emit(elementId, {
            kind: "color-space-convert",
            spans: visible,
            reference,
            input: child(node.input),
            direction: node.direction,
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "spatial") {
        bindings.set(elementId, { path, node: nodeId });
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "spatial", spans: visible, reference,
            input: child(node.input), spatial: node.spatial,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "temporal") {
        return {
          root: emit(elementId, {
            kind: "temporal", spans: visible, reference,
            input: child(node.input), temporal: bindTemporalProgram(node.temporal, output.quality),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "path-mask") {
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "path-mask", spans: visible, reference,
            pathMask: node.pathMask,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      if (node.kind === "space-3d") {
        const controls = controlsFor(node.controlMappings);
        return {
          root: emit(elementId, {
            kind: "space-3d", spans: visible, reference,
            inputs: Object.fromEntries(Object.entries(node.inputs).map(([name, input]) => [name, child(input)])),
            space3d: node.space3d,
            ...(controls === undefined ? {} : { controls }),
          }),
          nodes: localNodes,
        };
      }
      bindings.set(elementId, { path, node: nodeId });
      const controls = controlsFor(node.controlMappings);
      const occ = node.sourceOccurrence === undefined ? undefined : graph.occurrences[node.sourceOccurrence];
      const read = occ && visiblePicture(occ);
      const spans = read?.spans ?? visible;
      const sourceTime = occ && sourceTimeFor(occ);
      if (node.kind === "shader") {
        return {
          root: emit(elementId, {
            kind: "shader", spans, reference,
            inputs: Object.fromEntries(Object.entries(node.inputs).map(([name, input]) => [name, child(input)])),
            shader: node.shader,
            ...(controls === undefined ? {} : { controls }),
            ...(sourceTime === undefined ? {} : { sourceTime }),
            ...(node.dependencies === undefined ? {} : { dependencies: node.dependencies }),
          }),
          nodes: localNodes,
        };
      }
      return {
        root: emit(elementId, {
          kind: "canvas", spans, reference,
          program: node.visual,
          inputs: Object.fromEntries(Object.entries(node.inputs).map(([name, input]) => [name, child(input)])),
          ...(controls === undefined ? {} : { controls }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          ...(sourceTime === undefined ? {} : { sourceTime }),
        }),
        nodes: localNodes,
      };
    };
    return (density: number) => build(graph.root, density);
  };
  const rootSub = sampledClock(program, rootPositions)(scale);
  const left = (output.canvas.width - width * scale) / 2;
  const top = (output.canvas.height - height * scale) / 2;
  let rootId = rootSub.root;
  if (scale !== 1 || left !== 0 || top !== 0) {
    const fittedId = `${program.id}/output`;
    outputNodes[fittedId] = {
      kind: "box",
      spans: whole,
      reference: { x: 0, y: 0, width, height },
      clip: true,
      ...(left !== 0 || top !== 0 ? { offset: [left, top] as const } : {}),
      ...(scale !== 1 ? { scale } : {}),
      children: [rootId],
    };
    rootId = fittedId;
  }
  const placements = [...placementRecords.values()].flat();
  const input: PictureProgramInput = {
    ...(output.onItemPlacement === undefined ? {} : {
      retainedNodes: new Set(placements.map(({ element }) => pictureElementId(element))),
    }),
    id: program.id,
    frameRate: output.frameRate,
    frameCount: totalFrameCount,
    canvas: output.canvas,
    ...(output.quality === undefined ? {} : { quality: output.quality }),
    ...(program.picture.colorSpace === "linear-srgb"
      ? {
          workingSpace: {
            colorSpace: "linear-srgb" as const,
            precision: "float16" as const,
            displayTransform: program.picture.displayTransform ?? "standard",
          },
        }
      : {}),
    root: rootId,
    nodes: outputNodes,
  };
  if (cache !== undefined) {
    const template = indexTemplate(program, input, bindings, placements, sampling);
    for (const { part, element } of template.placements) output.onItemPlacement?.(part, element);
    cache.templates.delete(key);
    cache.templates.set(key, template);
    while (cache.templates.size > 8) cache.templates.delete(cache.templates.keys().next().value!);
    return template.compilation.program;
  }
  for (const { part, element } of placements) output.onItemPlacement?.(part, element);
  return compilePictureProgram(input);
}
