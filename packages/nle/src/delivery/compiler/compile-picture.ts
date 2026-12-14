import type { HtmlPictureGeometry } from "@hypit/picture-program";
import { NlePictureSamplingCache } from "./picture-sampling-cache.js";
import { compilationGraphChanges } from "./graph-changes.js";
import { projectNleTime } from "../../index.js";
import { occurrenceParentRange } from "./occurrence.js";
import { pictureFramePositions } from "./output.js";
import { pictureNodeSpatialDomains } from "./picture.js";
import { invertSpatialMap, type LocalSpatialDomain, type SpatialMap } from "./spatial.js";
import type { CompilationGraph, NlePicturePlacementPart, PictureOccurrence } from "./types.js";
import {
  compileHtmlPictureProgram,
  HtmlPictureCompilation,
  isHtmlCanvasVisual,
  isHtmlShaderVisual,
  type HtmlCanvas,
  type HtmlFrameRate,
  type HtmlFrameSpan,
  type HtmlPictureElement,
  type HtmlPictureProgramInput,
  type HtmlPictureReconstruction,
  type HtmlPictureStyle,
  type HtmlProgram,
  type HtmlVisual,
} from "@hypit/picture-program";
import {
  addRational, compareExactTemporalValues, compareRational, createRationalTemporalMapEvaluator,
  exactTemporalRational, exactTemporalZero, exactTemporalFrameCount, projectTemporalMapSample, subtractRational, subtractExactTemporalValues,
  type ExactTemporalValue, type RationalTemporalMapEvaluation, type TemporalRange,
} from "@hypit/temporal/algebra";
import type { ResolvedMedia } from "@hypit/media";

function domainStyle(domain: LocalSpatialDomain): readonly HtmlPictureStyle[] {
  return [
    { name: "position", value: "absolute" },
    { name: "left", value: "0" },
    { name: "top", value: "0" },
    { name: "width", value: `${domain.region.width}px` },
    { name: "height", value: `${domain.region.height}px` },
    { name: "transform-origin", value: "0 0" },
  ];
}

function remapComponents(value: SpatialMap): readonly [number, number, number, number, number, number] {
  const transform = invertSpatialMap(value).transform;
  const source = value.source.region;
  const target = value.target.region;
  const x = transform.xx * source.x + transform.xy * source.y + transform.tx - target.x;
  const y = transform.yx * source.x + transform.yy * source.y + transform.ty - target.y;
  return [transform.xx, transform.yx, transform.xy, transform.yy, x, y];
}

function cssTransform(value: SpatialMap): string {
  const [a, b, c, d, x, y] = remapComponents(value);
  return `matrix(${a},${b},${c},${d},${x},${y})`;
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

type SampledFrame = RationalTemporalMapEvaluation & { readonly frame: number };

function intersectSpans(left: readonly HtmlFrameSpan[], right: readonly HtmlFrameSpan[]): readonly HtmlFrameSpan[] {
  const result: HtmlFrameSpan[] = [];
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

function framesInSpans<T extends { readonly frame: number }>(frames: readonly T[], spans: readonly HtmlFrameSpan[]): T[] {
  let index = 0;
  return frames.filter(({ frame }) => {
    while (index < spans.length && frame >= spans[index]!.endFrameExclusive) index++;
    return index < spans.length && frame >= spans[index]!.startFrame;
  });
}

type PictureBinding = { readonly path: readonly string[]; readonly node: string; readonly occurrence?: string };
type PictureTemplate = {
  readonly html: HtmlPictureCompilation;
  readonly sampling: NlePictureSamplingCache;
  readonly graph: CompilationGraph;
  readonly input: HtmlPictureProgramInput;
  readonly elements: ReadonlyMap<string, { element: HtmlPictureElement; parent?: string }>;
  readonly dependencies: ReadonlyMap<string, readonly string[]>;
  readonly bindings: ReadonlyMap<string, PictureBinding>;
  readonly placements: readonly { readonly part: NlePicturePlacementPart; readonly element: string }[];
};

/** Retain the exact sampling/layout plan while only contribution values change. */
export class NlePictureCompilationCache {
  readonly templates = new Map<string, PictureTemplate>();
  clear(): void { this.templates.clear(); }
}

function children(element: HtmlPictureElement): readonly HtmlPictureElement[] {
  if (element.kind === "box") return element.children;
  if (element.kind === "alpha-mask") return [element.content, element.matte];
  if (element.kind === "alpha-mix") return [element.content, element.effect, element.matte];
  if (element.kind === "rgb-transfer" || element.kind === "gaussian-blur" || element.kind === "drop-shadow" || element.kind === "border" || element.kind === "spatial" || element.kind === "temporal") return [element.content];
  if (element.kind === "dissolve") return [element.outgoing, element.incoming];
  if (element.kind === "shader") return element.inputs.map(entry => entry.element);
  if (element.kind === "canvas") return (element.inputs ?? []).map(entry => entry.element);
  return [];
}
function indexTemplate(graph: CompilationGraph, input: HtmlPictureProgramInput, bindings: ReadonlyMap<string, PictureBinding>,
  placements: PictureTemplate["placements"], sampling: NlePictureSamplingCache): PictureTemplate {
  const elements = new Map<string, { element: HtmlPictureElement; parent?: string }>();
  const visit = (element: HtmlPictureElement, parent?: string) => {
    elements.set(element.id, { element, ...(parent === undefined ? {} : { parent }) });
    for (const child of children(element)) visit(child, element.id);
  };
  visit(input.root);
  sampling.retain(new Set(elements.keys()));
  bindings = new Map([...bindings].filter(([id]) => elements.has(id)));
  placements = [...new Map(placements.filter(({ element }) => elements.has(element)).map(entry => [JSON.stringify([entry.element, entry.part.kind, entry.part.item]), entry])).values()];
  const dependencies = new Map<string, string[]>();
  for (const [id, binding] of bindings) {
    const key = JSON.stringify([binding.path, binding.occurrence === undefined ? "node" : "occurrence", binding.occurrence ?? binding.node]);
    const consumers = dependencies.get(key) ?? []; consumers.push(id); dependencies.set(key, consumers);
  }
  return { html: new HtmlPictureCompilation(input), sampling, graph, input, bindings, placements, elements, dependencies };
}
function shape(value: unknown): string | undefined {
  return JSON.stringify(value, (key, value: unknown) => {
    if (key === "visual") {
      if (value !== null && typeof value === "object" && "kind" in value) {
        const kind = (value as { kind?: string }).kind;
        if (kind === "canvas") return { kind: "canvas", temporal: (value as { temporal?: unknown }).temporal };
        if (kind === "shader" && "shader" in value) {
          const s = (value as {
            shader: {
              evaluate?: string;
              passes: readonly { id: string; fragment: string }[];
              animatedParams?: unknown;
              uniformBindings?: unknown;
            };
          }).shader;
          return {
            kind: "shader",
            evaluate: s.evaluate,
            passes: s.passes.map(p => [p.id, p.fragment]),
            animatedParams: s.animatedParams,
            uniformBindings: s.uniformBindings,
          };
        }
      }
      return { animated: value !== null && typeof value === "object" && "setup" in value && value.setup !== undefined };
    }
    if (key === "spatial" && value !== null && typeof value === "object" && ("evaluate" in value || "state" in value)) {
      const s = value as { evaluate?: string; animatedParams?: unknown };
      return { evaluate: s.evaluate, animatedParams: s.animatedParams };
    }
    if (key === "shader" && value !== null && typeof value === "object" && "passes" in value) {
      const s = value as {
        evaluate?: string;
        passes: readonly { id: string; fragment: string }[];
        spatial?: unknown;
        animatedParams?: unknown;
        uniformBindings?: unknown;
      };
      return {
        evaluate: s.evaluate,
        passes: s.passes.map(p => [p.id, p.fragment]),
        spatial: s.spatial,
        animatedParams: s.animatedParams,
        uniformBindings: s.uniformBindings,
      };
    }
    if (key === "transfer" || key === "child") return undefined;
    if (value !== null && typeof value === "object" && "kind" in value && value.kind === "remap") {
      const node = value as Extract<import("./types.js").PictureNode, { kind: "remap" }>;
      return { ...node, mapping: { ...node.mapping, transform: { ...node.mapping.transform, tx: 0, ty: 0 } } };
    }
    return value;
  });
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
    if (shape(old) !== shape(value)) return false;
    if (old?.kind === "composition" && value?.kind === "composition") {
      if (!changedBindings(old.child, value.child, [...path, id], changed)) return false;
    } else changed.add(JSON.stringify([path, "node", id]));
  }
  for (const id of occurrences) {
    if (shape(before.picture?.occurrences[id]) !== shape(next.picture?.occurrences[id])) return false;
    changed.add(JSON.stringify([path, "occurrence", id]));
  }
  return true;
}
function refreshPicture(template: PictureTemplate, graph: CompilationGraph): PictureTemplate | undefined {
  const changed = new Set<string>();
  if (!changedBindings(template.graph, graph, [], changed)) return undefined;
  const replacements = new Map<string, HtmlPictureElement>();
  const dirty = new Set<string>();
  for (const key of changed) for (const id of template.dependencies.get(key) ?? []) {
    const binding = template.bindings.get(id)!;
    let selected = graph;
    for (const id of binding.path) selected = (selected.picture!.nodes[id]! as Extract<import("./types.js").PictureNode, { kind: "composition" }>).child;
    const node = selected.picture!.nodes[binding.node]!;
    const element = template.elements.get(id)!.element;
    if (node.kind === "use") {
      const content = selected.picture!.occurrences[node.occurrence]!.content;
      if (content.kind !== "visual") return undefined;
      if (isHtmlShaderVisual(content.visual)) {
        const shader = node.animatedParams === undefined
          ? content.visual.shader
          : { ...content.visual.shader, animatedParams: { ...node.animatedParams, ...(content.visual.shader.animatedParams ?? {}) } };
        replacements.set(id, { ...element, shader,
          ...(content.visual.dependencies === undefined ? {} : { dependencies: content.visual.dependencies }) } as HtmlPictureElement);
      } else {
        replacements.set(id, { ...element, program: content.visual } as HtmlPictureElement);
      }
    } else if (node.kind === "rgb-transfer") replacements.set(id, { ...element, transfer: node.transfer } as HtmlPictureElement);
    else if (node.kind === "gaussian-blur") replacements.set(id, { ...element, blur: node.blur } as HtmlPictureElement);
    else if (node.kind === "drop-shadow") replacements.set(id, { ...element, shadow: node.shadow } as HtmlPictureElement);
    else if (node.kind === "border") replacements.set(id, { ...element, border: node.border } as HtmlPictureElement);
    else if (node.kind === "dissolve") replacements.set(id, { ...element, dissolve: node.dissolve } as HtmlPictureElement);
    else if (node.kind === "spatial") replacements.set(id, { ...element, spatial: node.spatial } as HtmlPictureElement);
    else if (node.kind === "temporal") replacements.set(id, { ...element, temporal: node.temporal } as HtmlPictureElement);
    else if (node.kind === "shader") replacements.set(id, { ...element, shader: node.shader } as HtmlPictureElement);
    else if (node.kind === "canvas") replacements.set(id, { ...element, program: node.visual } as HtmlPictureElement);
    else if (node.kind === "remap") {
      if (element.transform !== undefined) replacements.set(id, { ...element, transform: cssTransform(node.mapping) });
      else if (element.geometry?.kind === "map") replacements.set(id, { ...element, geometry: { ...element.geometry, matrix: remapMatrix(node.mapping) } });
    }
    let ancestor: string | undefined = id;
    while (ancestor !== undefined && !dirty.has(ancestor)) { dirty.add(ancestor); ancestor = template.elements.get(ancestor)!.parent; }
  }
  const elements = new Map(template.elements);
  const visit = (element: HtmlPictureElement): HtmlPictureElement => {
    if (!dirty.has(element.id)) return element;
    let value = replacements.get(element.id) ?? element;
    if (value.kind === "box") value = { ...value, children: value.children.map(visit) };
    else if (value.kind === "alpha-mask") value = { ...value, content: visit(value.content), matte: visit(value.matte) };
    else if (value.kind === "alpha-mix") value = { ...value, content: visit(value.content), effect: visit(value.effect), matte: visit(value.matte) };
    else if (value.kind === "rgb-transfer" || value.kind === "gaussian-blur" || value.kind === "drop-shadow" || value.kind === "border" || value.kind === "spatial" || value.kind === "temporal") value = { ...value, content: visit(value.content) };
    else if (value.kind === "dissolve") value = { ...value, outgoing: visit(value.outgoing), incoming: visit(value.incoming) };
    else if (value.kind === "shader") value = { ...value, inputs: value.inputs.map(entry => ({ ...entry, element: visit(entry.element) })) };
    else if (value.kind === "canvas" && value.inputs !== undefined) value = { ...value, inputs: value.inputs.map(entry => ({ ...entry, element: visit(entry.element) })) };
    elements.set(value.id, { ...elements.get(value.id)!, element: value });
    return value;
  };
  const input = { ...template.input, root: visit(template.input.root) };
  template.html.update(input, replacements);
  template.sampling.begin(graph);
  return { ...template, graph, elements, input };
}

/** Compute the minimal sorted frame set needed to evaluate temporal (motion blur) neighborhoods for `frames`. */
export function expandTemporalSupportFrames(
  program: CompilationGraph,
  frameRate: HtmlFrameRate,
  frames: readonly number[],
  range?: TemporalRange,
): readonly number[] {
  if (frames.length === 0 || program.picture === undefined) return frames;
  const totalFrames = exactTemporalFrameCount(
    range === undefined ? program.domain.duration : subtractExactTemporalValues(range.end, range.start),
    frameRate,
  );
  if (!Number.isSafeInteger(totalFrames) || totalFrames <= 0) return frames;

  const visitGraph = (graphProgram: CompilationGraph): { readonly back: number; readonly fwd: number } => {
    const graph = graphProgram.picture;
    if (graph === undefined) return { back: 0, fwd: 0 };
    const memo = new Map<string, { readonly back: number; readonly fwd: number }>();
    const visitNode = (nodeId: string): { readonly back: number; readonly fwd: number } => {
      const cached = memo.get(nodeId);
      if (cached !== undefined) return cached;
      // Cycle guard in case of malformed graph.
      memo.set(nodeId, { back: 0, fwd: 0 });
      const node = graph.nodes[nodeId];
      if (node === undefined) return { back: 0, fwd: 0 };
      let back = 0;
      let fwd = 0;
      const merge = (child: { readonly back: number; readonly fwd: number }) => {
        if (child.back > back) back = child.back;
        if (child.fwd > fwd) fwd = child.fwd;
      };
      switch (node.kind) {
        case "temporal": {
          const inner = visitNode(node.input);
          const shutter = Math.max(0, node.temporal.shutter);
          const anchor = node.temporal.anchor ?? "centered";
          const addBack = anchor === "trailing" ? shutter : anchor === "leading" ? 0 : shutter / 2;
          const addFwd = anchor === "leading" ? shutter : anchor === "trailing" ? 0 : shutter / 2;
          back = inner.back + addBack;
          fwd = inner.fwd + addFwd;
          break;
        }
        case "composition":
          merge(visitGraph(node.child));
          break;
        case "use":
        case "transparent":
          break;
        case "over":
          for (const input of node.inputs) merge(visitNode(input));
          break;
        case "alpha-mask":
          merge(visitNode(node.content));
          merge(visitNode(node.matte));
          break;
        case "alpha-mix":
          merge(visitNode(node.input));
          merge(visitNode(node.effect));
          merge(visitNode(node.matte));
          break;
        case "dissolve":
          merge(visitNode(node.outgoing));
          merge(visitNode(node.incoming));
          break;
        case "shader":
        case "canvas":
          for (const input of Object.values(node.inputs)) merge(visitNode(input));
          break;
        case "restrict":
        case "composite":
        case "crop":
        case "remap":
        case "gaussian-blur":
        case "drop-shadow":
        case "border":
        case "rgb-transfer":
        case "spatial":
          merge(visitNode(node.input));
          break;
        case "path-mask":
          break;
      }
      const result = { back, fwd };
      memo.set(nodeId, result);
      return result;
    };
    return visitNode(graph.root);
  };

  const radius = visitGraph(program);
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
  output: { readonly frameRate: HtmlFrameRate; readonly canvas: HtmlCanvas;
    readonly range?: TemporalRange; readonly frames?: readonly number[];
    readonly onItemPlacement?: (part: NlePicturePlacementPart, element: string) => void },
  cache?: NlePictureCompilationCache,
): HtmlProgram {
  if (program.picture === undefined || program.pictureDomain === undefined) {
    throw new Error("HTML compilation requires Picture output.");
  }
  const { onItemPlacement: _callback, ...profile } = output;
  const key = JSON.stringify([program.id, profile]);
  const previous = cache?.templates.get(key);
  const refreshed = previous === undefined ? undefined : refreshPicture(previous, program);
  if (refreshed !== undefined) {
    for (const { part, element } of refreshed.placements) output.onItemPlacement?.(part, element);
    cache!.templates.delete(key);
    cache!.templates.set(key, refreshed);
    return refreshed.html.program;
  }
  const sampling = previous?.sampling ?? new NlePictureSamplingCache();
  sampling.begin(program);
  const bindings = new Map<string, PictureBinding>(previous?.bindings);
  const placementRecords = new Map<string, { part: NlePicturePlacementPart; element: string }[]>();
  for (const entry of previous?.placements ?? []) {
    const values = placementRecords.get(entry.element) ?? []; values.push(entry); placementRecords.set(entry.element, values);
  }
  const outputPositions = pictureFramePositions(program, output.frameRate, output.range, output.frames);
  const frameCount = outputPositions.length;
  if (!Number.isSafeInteger(frameCount) || frameCount <= 0) throw new Error("HTML output frame count is invalid.");
  const { width, height } = program.pictureDomain.region;
  const scale = Math.min(output.canvas.width / width, output.canvas.height / height);
  const whole: readonly HtmlFrameSpan[] = [{ startFrame: 0, endFrameExclusive: frameCount }];
  const spatialDomains = new Map<CompilationGraph, ReturnType<typeof pictureNodeSpatialDomains>>();
  const outputGrid = <T>(samples: readonly SampledFrame[], read: (sample: SampledFrame) => T | null): (T | null)[] => {
    const frames = Array<T | null>(frameCount).fill(null);
    for (const sample of samples) frames[sample.frame] = read(sample);
    return frames;
  };
  const sampledClock = (childProgram: CompilationGraph, positions: readonly SampledFrame[],
    rootScope = false, scope = program.id, path: readonly string[] = []) => {
    const program = childProgram;
    const graph = program.picture!;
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
      let high = frameCount;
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
    const spansForRange = (range: TemporalRange): readonly HtmlFrameSpan[] => {
      if (!rootScope) return activeSpans(framesForRange(range));
      const startFrame = firstFrameAt(range.start);
      const endFrameExclusive = firstFrameAt(range.end);
      return startFrame === endFrameExclusive ? [] : [{ startFrame, endFrameExclusive }];
    };
    type PictureFrames = {
      readonly activeFrames: readonly SampledFrame[];
      readonly spans: readonly HtmlFrameSpan[];
      readonly samples?: readonly SampledFrame[];
    };
    const occurrenceClock = (occurrence: PictureOccurrence) => {
      const offset = subtractRational(exactTemporalRational(occurrence.placement.active.start),
        exactTemporalRational(occurrence.placement.start));
      return (sample: SampledFrame) => addRational(sample.position, offset);
    };
    const pictureReads = new Map<string, PictureFrames>();
    const readPicture = (occurrence: PictureOccurrence): PictureFrames => {
      const cached = pictureReads.get(occurrence.id);
      if (cached !== undefined) return cached;
      const activeFrames = framesForRange(occurrenceParentRange(occurrence));
      const picture = occurrence.picture!;
      if (picture.kind === "constant") {
        const read = { activeFrames, spans: activeSpans(activeFrames) };
        pictureReads.set(occurrence.id, read);
        return read;
      }
      const evaluate = createRationalTemporalMapEvaluator(picture.mapping);
      const local = occurrenceClock(occurrence);
      const visible: SampledFrame[] = [];
      const samples = activeFrames.flatMap(at => {
        const sample = evaluate(local(at), at.sourceSide);
        if (sample === undefined) return [];
        visible.push(at);
        return [{ ...sample, frame: at.frame }];
      });
      const read = { activeFrames: visible, spans: activeSpans(samples), samples };
      pictureReads.set(occurrence.id, read);
      return read;
    };
    const mediaElement = (
      media: ResolvedMedia,
      assetPath: string | undefined,
      elementId: string,
      domain: LocalSpatialDomain,
      read: ReturnType<typeof readPicture>,
      reconstruction: HtmlPictureReconstruction | undefined,
    ): HtmlPictureElement => {
      const picture = media.interpretation.picture;
      if (picture === undefined) throw new Error(`Media Picture ${elementId} has no selected stream.`);
      const { spans } = read;
      if (picture.kind === "constant") return {
        kind: "image",
        id: elementId,
        spans,
        style: [...domainStyle(domain), { name: "object-fit", value: "fill" }],
        resource: media.resource,
        picture: picture.interpretation.picture,
      };
      const evaluateMedia = createRationalTemporalMapEvaluator(picture.map);
      return {
        kind: "video",
        id: elementId,
        ...(assetPath === undefined ? {} : { assetPath }),
        spans,
        style: [...domainStyle(domain), { name: "object-fit", value: "fill" }],
        resource: media.resource,
        streamIndex: picture.streamIndex,
        presentationStart: structuredClone(picture.presentationStart),
        interpretation: structuredClone(picture.interpretation),
        ...(reconstruction === undefined ? {} : { reconstruction: structuredClone(reconstruction) }),
        sourceFrames: outputGrid(read.samples!, source => {
          const sample = evaluateMedia(source.position, source.sourceSide);
          if (sample === undefined) return null;
          const frame = projectTemporalMapSample(sample, picture.presentationStart.timeBase);
          return { position: frame.position, side: frame.sourceSide };
        }),
      };
    };
    const clockKey = JSON.stringify(positions, (_key,value:unknown) => typeof value === "bigint" ? value.toString() : value);
    const build = (nodeId: string, density: number, sharedNodes?: ReadonlyMap<string, string>,
      coverage: readonly HtmlFrameSpan[] = active, branch = ""): HtmlPictureElement => {
      const key = `${scope}/${branch}/${nodeId}`;
      const context = JSON.stringify([density, [...(sharedNodes ?? [])], coverage, clockKey]);
      return sampling.sample(program, nodeId, key, context, () => {
        const element = buildNode(nodeId, density, sharedNodes, coverage, branch);
        const node = graph.nodes[nodeId]!, region = localDomains.get(nodeId)!.region;
        const reference = { x: 0, y: 0, width: region.width, height: region.height };
        let geometry: HtmlPictureGeometry = { kind: "leaf", reference };
        if (element.kind === "rgb-transfer" || element.kind === "gaussian-blur" || element.kind === "drop-shadow" || element.kind === "border") geometry = { kind: "union", reference, inputs: [element.content.id] };
        else if (element.kind === "dissolve") geometry = { kind: "union", reference, inputs: [element.outgoing.id, element.incoming.id] };
        else if (element.kind === "spatial") geometry = { kind: "union", reference, inputs: [element.content.id] };
        else if (element.kind === "temporal") geometry = { kind: "union", reference, inputs: [element.content.id] };
        else if (element.kind === "shader") geometry = element.inputs.length === 0
          ? { kind: "leaf", reference }
          : { kind: "union", reference, inputs: element.inputs.map(entry => entry.element.id) };
        else if (element.kind === "canvas") geometry = (element.inputs?.length ?? 0) === 0
          ? { kind: "leaf", reference }
          : { kind: "union", reference, inputs: element.inputs!.map(entry => entry.element.id) };
        else if (element.kind === "alpha-mask") geometry = element.invert
          ? { kind: "union", reference, inputs: [element.content.id] }
          : { kind: "intersection", reference, inputs: [element.content.id, element.matte.id] };
        else if (element.kind === "alpha-mix") geometry = { kind: "union", reference, inputs: [element.content.id, element.effect.id] };
        else if (element.kind === "box") {
          if ((node.kind === "over" || node.kind === "restrict" || node.kind === "composite") && element.children.length > 0) {
            geometry = { kind: "union", reference, inputs: element.children.map(child => child.id) };
          }
          else if (node.kind === "crop") {
            const offset = element.children[0];
            const source = offset?.kind === "box" ? offset.children[0] : undefined;
            const input = source?.kind === "box" ? source.children[0] : undefined;
            if (input) geometry = { kind: "crop", reference, input: input.id,
              rect: { ...node.region, x: node.region.x - region.x, y: node.region.y - region.y } };
          } else if (node.kind === "remap") {
            const wrapper = element.children[0];
            const input = wrapper?.kind === "box" ? wrapper.children[0] : undefined;
            if (input) geometry = { kind: "map", reference, input: input.id, matrix: remapMatrix(node.mapping) };
          }
        }
        return { ...element, geometry };
      });
    };
    const buildNode = (nodeId: string, density: number, sharedNodes?: ReadonlyMap<string, string>,
      coverage: readonly HtmlFrameSpan[] = active, branch = ""): HtmlPictureElement => {
      const node = graph.nodes[nodeId]!;
      const domain = localDomains.get(nodeId)!;
      const elementId = `${scope}/${branch}/${nodeId}`;
      bindings.delete(elementId); bindings.delete(`${elementId}:transform`);
      for (const id of [elementId, `${elementId}:transform`, `${elementId}/crop-offset`]) placementRecords.delete(id);
      const roleId = (role: string) => `${elementId}/${role}`;
      // Restrictions constrain all descendant work, including media reads and Component clocks.
      // Expanding the complete input under every timed branch multiplies the scene at each Adjust.
      const visible = node.kind === "restrict" ? intersectSpans(coverage, spansForRange(node.range)) : coverage;
      if (visible.length === 0) return { kind: "box", id: elementId, spans: [], style: [], children: [] };
      const child = (input: string, scale = density) => build(input, scale, sharedNodes, visible, node.kind === "restrict" ? `${branch}/${nodeId}` : branch);
      const raster = () => {
        const size = { width: domain.region.width, height: domain.region.height };
        return {
          id: elementId, spans: visible, style: domainStyle(domain), size,
          raster: { width: Math.max(1, Math.round(size.width * density)), height: Math.max(1, Math.round(size.height * density)) },
        };
      };
      const sharedTarget = sharedNodes?.get(nodeId);
      if (sharedTarget !== undefined) {
        return { kind: "ref", id: elementId, target: sharedTarget, spans: visible, style: domainStyle(domain) };
      }
      const part = graph.placements?.[nodeId];
      if (part?.kind === "bounds" || part?.kind === "root") notify?.(part, elementId);
      if (node.kind === "transparent") return { kind: "box", id: elementId, spans: [], style: domainStyle(domain), children: [] };
      if (node.kind === "composition") {
        const evaluate = createRationalTemporalMapEvaluator(node.mapping);
        const start = exactTemporalRational(node.start);
        const samples = framesInSpans(positions, visible).flatMap(at => {
          const sample = evaluate(subtractRational(at.position, start), at.sourceSide);
          return sample === undefined ? [] : [{ ...sample, frame: at.frame }];
        });
        const spans = activeSpans(samples);
        return {
          kind: "box", id: elementId, spans, isolate: true,
          style: [...domainStyle(domain), { name: "overflow", value: "hidden" }],
          children: spans.length === 0 ? [] : [sampledClock(node.child, samples, false, elementId, [...path, nodeId])(density)],
        };
      }
      const sampleControls = (controlMappings?: Readonly<Record<string, import("@hypit/temporal/algebra").TemporalMap>>) => {
        if (controlMappings === undefined) return undefined;
        const controls = Object.entries(controlMappings).map(([name, mapping]) => ({
          name, evaluate: createRationalTemporalMapEvaluator(mapping), positions: Array<ExactTemporalValue | null>(frameCount).fill(null),
        }));
        if (controls.length > 0) {
          for (const at of framesInSpans(positions, visible)) {
            const observed = controls.map(control => control.evaluate(at.position, at.sourceSide)?.position);
            if (observed.some(position => position === undefined)) continue;
            for (const [index, control] of controls.entries()) control.positions[at.frame] = projectNleTime(observed[index]!);
          }
        }
        return controls.length === 0 ? undefined : Object.fromEntries(controls.map(control => [control.name, control.positions]));
      };
      if (node.kind === "use") {
        const occurrence = graph.occurrences[node.occurrence]!;
        const { content, picture } = occurrence;
        const fullRead = readPicture(occurrence);
        const read: PictureFrames = { activeFrames: framesInSpans(fullRead.activeFrames, visible),
          spans: intersectSpans(fullRead.spans, visible),
          ...(fullRead.samples === undefined ? {} : { samples: framesInSpans(fullRead.samples, visible) }) };
        if (content.kind === "media") {
          return mediaElement(content.media, content.assetPath, elementId, domain, read,
            picture.kind === "signal" ? picture.reconstruction : undefined);
        }
        bindings.set(elementId, { path, node: nodeId, occurrence: occurrence.id });
        const controlPositions = sampleControls(node.controlMappings);
        const buildSourceTimes = () => Object.fromEntries(read.activeFrames.map((at, index) => {
          const source = read.samples?.[index];
          return [at.frame, source === undefined ? exactTemporalZero() : projectNleTime(source.position)];
        }));
        if (isHtmlCanvasVisual(content.visual)) {
          return {
            kind: "canvas" as const,
            id: elementId,
            spans: read.spans,
            style: domainStyle(domain),
            program: content.visual,
            sourceTimes: buildSourceTimes(),
            ...(controlPositions === undefined ? {} : { controlPositions }),
            ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
          };
        }
        if (isHtmlShaderVisual(content.visual)) {
          const shader = node.animatedParams === undefined
            ? content.visual.shader
            : { ...content.visual.shader, animatedParams: { ...node.animatedParams, ...(content.visual.shader.animatedParams ?? {}) } };
          return {
            kind: "shader" as const,
            id: elementId,
            spans: read.spans,
            style: domainStyle(domain),
            inputs: [],
            shader,
            sourceTimes: buildSourceTimes(),
            ...(controlPositions === undefined ? {} : { controlPositions }),
            ...(content.visual.dependencies === undefined ? {} : { dependencies: content.visual.dependencies }),
          };
        }
        const element = {
          kind: "program" as const, id: elementId, spans: read.spans, style: domainStyle(domain),
          program: content.visual,
          ...(controlPositions === undefined ? {} : { controlPositions }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        };
        if (content.visual.setup === undefined) return element;
        return { ...element, sourceTimes: buildSourceTimes() };
      }
      if (node.kind === "over") return {
        kind: "box", id: elementId, spans: visible, style: domainStyle(domain),
        ...(node.isolate ? { isolate: true } : {}),
        children: node.inputs.map(input => child(input)),
      };
      if (node.kind === "restrict") return {
        kind: "box", id: elementId, spans: visible, style: domainStyle(domain), children: [child(node.input)],
      };
      if (node.kind === "composite") {
        bindings.set(elementId, { path, node: nodeId });
        return {
          kind: "box", id: elementId, spans: visible, style: domainStyle(domain),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(node.blendMode === undefined ? {} : { blendMode: node.blendMode }),
          children: [child(node.input)],
        };
      }
      if (node.kind === "crop") {
        const source = localDomains.get(node.input)!.region;
        const x = node.region.x - source.x;
        const y = node.region.y - source.y;
        const offset = roleId("crop-offset");
        if (part?.kind === "bounds") notify?.(part, offset);
        return {
          kind: "box", id: elementId, spans: visible,
          style: [...domainStyle(domain), { name: "overflow", value: "hidden" }],
          children: [{
            kind: "box", id: offset, spans: visible,
            style: [
              { name: "position", value: "absolute" }, { name: "left", value: `${x}px` }, { name: "top", value: `${y}px` },
              { name: "width", value: `${node.region.width}px` }, { name: "height", value: `${node.region.height}px` },
              { name: "overflow", value: "hidden" },
            ],
            children: [{
              kind: "box", id: roleId("crop-source"), spans: visible,
              style: [
                { name: "position", value: "absolute" }, { name: "left", value: `${-x}px` }, { name: "top", value: `${-y}px` },
                { name: "width", value: `${source.width}px` }, { name: "height", value: `${source.height}px` },
              ], children: [child(node.input)],
            }],
          }],
        };
      }
      if (node.kind === "remap") {
        const transform = `${elementId}:transform`;
        bindings.set(elementId, { path, node: nodeId });
        bindings.set(transform, { path, node: nodeId });
        if (part?.kind === "position" || part?.kind === "fit") notify?.(part, transform);
        if (part?.kind === "fit") notify?.({ item: part.item, kind: "bounds" }, elementId);
        const { xx, xy, yx, yy } = invertSpatialMap(node.mapping).transform;
        const sourceDensity = density * Math.max(Math.hypot(xx, yx), Math.hypot(xy, yy));
        return {
          kind: "box", id: elementId, spans: visible, style: domainStyle(domain),
          children: [{
            kind: "box", id: transform, spans: visible, transform: cssTransform(node.mapping),
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0" },
              { name: "top", value: "0" },
              { name: "transform-origin", value: "0 0" },
            ],
            children: [child(node.input, sourceDensity)],
          }],
        };
      }
      if (node.kind === "alpha-mask") {
        const controlPositions = sampleControls(node.controlMappings);
        return {
          ...raster(), kind: "alpha-mask", content: child(node.content), matte: build(node.matte, density, sharedNodes, visible, roleId("matte")),
          ...(node.mode === undefined ? {} : { mode: node.mode }),
          ...(node.invert ? { invert: true } : {}),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
          ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
          ...(controlPositions === undefined ? {} : { controlPositions }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        };
      }
      if (node.kind === "gaussian-blur") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          kind: "gaussian-blur", id: elementId, spans: visible, style: domainStyle(domain),
          content: child(node.input), blur: node.blur,
          ...(controlPositions === undefined ? {} : { controlPositions }),
        };
      }
      if (node.kind === "drop-shadow") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          kind: "drop-shadow", id: elementId, spans: visible, style: domainStyle(domain),
          content: child(node.input), shadow: node.shadow,
          ...(controlPositions === undefined ? {} : { controlPositions }),
        };
      }
      if (node.kind === "border") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          kind: "border", id: elementId, spans: visible, style: domainStyle(domain),
          content: child(node.input), border: node.border,
          ...(controlPositions === undefined ? {} : { controlPositions }),
        };
      }
      if (node.kind === "dissolve") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          kind: "dissolve", id: elementId, spans: visible, style: domainStyle(domain),
          outgoing: build(node.outgoing, density, sharedNodes, visible, roleId("outgoing")),
          incoming: build(node.incoming, density, sharedNodes, visible, roleId("incoming")),
          dissolve: node.dissolve,
          ...(controlPositions === undefined ? {} : { controlPositions }),
        };
      }
      if (node.kind === "rgb-transfer") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          ...raster(), kind: "rgb-transfer", content: child(node.input), transfer: node.transfer,
          ...(node.evaluate === undefined ? {} : { evaluate: node.evaluate }),
          ...(node.data === undefined ? {} : { data: node.data }),
          ...(controlPositions === undefined ? {} : { controlPositions }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        };
      }
      if (node.kind === "alpha-mix") {
        const spans = intersectSpans(visible, node.ranges.flatMap(spansForRange).sort((left, right) => left.startFrame - right.startFrame));
        const content = child(node.input);
        if (spans.length === 0) return content;
        const effectInputs = new Map(sharedNodes).set(node.input, content.id);
        const windowed = (role: string, element: HtmlPictureElement): HtmlPictureElement => ({
          kind: "box", id: roleId(role), spans, style: domainStyle(domain), children: [element],
          geometry: { kind: "union", reference: { ...domain.region, x: 0, y: 0 }, inputs: [element.id] },
        });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          ...raster(), kind: "alpha-mix", content,
          effect: windowed("effect-window", build(node.effect, density, effectInputs, spans, roleId("effect"))),
          matte: windowed("matte-window", build(node.matte, density, sharedNodes, spans, roleId("matte"))),
          ...(node.mode === undefined ? {} : { mode: node.mode }),
          ...(node.invert ? { invert: true } : {}),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(node.opacityParam === undefined ? {} : { opacityParam: node.opacityParam }),
          ...(node.opacityScale === undefined ? {} : { opacityScale: node.opacityScale }),
          ...(controlPositions === undefined ? {} : { controlPositions }),
          ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        };
      }
      if (node.kind === "spatial") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          kind: "spatial", id: elementId, spans: visible, style: domainStyle(domain),
          content: child(node.input), spatial: node.spatial,
          ...(controlPositions === undefined ? {} : { controlPositions }),
        };
      }
      if (node.kind === "temporal") {
        bindings.set(elementId, { path, node: nodeId });
        return {
          kind: "temporal", id: elementId, spans: visible, style: domainStyle(domain),
          content: child(node.input), temporal: node.temporal,
        };
      }
      if (node.kind === "path-mask") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        return {
          kind: "path-mask", id: elementId, spans: visible, style: domainStyle(domain),
          pathMask: node.pathMask,
          ...(controlPositions === undefined ? {} : { controlPositions }),
        };
      }
      if (node.kind === "shader") {
        bindings.set(elementId, { path, node: nodeId });
        const controlPositions = sampleControls(node.controlMappings);
        let sourceTimes: Readonly<Record<number, ExactTemporalValue>> | undefined;
        let spans = visible;
        if (node.sourceOccurrence !== undefined) {
          const occ = graph.occurrences[node.sourceOccurrence];
          if (occ !== undefined) {
            const fullRead = readPicture(occ);
            const activeFrames = framesInSpans(fullRead.activeFrames, visible);
            spans = intersectSpans(fullRead.spans, visible);
            const samples = fullRead.samples === undefined ? undefined : framesInSpans(fullRead.samples, visible);
            sourceTimes = Object.fromEntries(activeFrames.map((at, index) => {
              const source = samples?.[index];
              return [at.frame, source === undefined ? exactTemporalZero() : projectNleTime(source.position)];
            }));
          }
        }
        return {
          kind: "shader", id: elementId, spans, style: domainStyle(domain),
          inputs: Object.entries(node.inputs).map(([name, input]) => ({ name, element: child(input) })),
          shader: node.shader,
          ...(controlPositions === undefined ? {} : { controlPositions }),
          ...(sourceTimes === undefined ? {} : { sourceTimes }),
          ...(node.dependencies === undefined ? {} : { dependencies: node.dependencies }),
        };
      }
      bindings.set(elementId, { path, node: nodeId });
      const controlPositions = sampleControls(node.controlMappings);
      let sourceTimes: Readonly<Record<number, ExactTemporalValue>> | undefined;
      let spans = visible;
      if (node.sourceOccurrence !== undefined) {
        const occ = graph.occurrences[node.sourceOccurrence];
        if (occ !== undefined) {
          const fullRead = readPicture(occ);
          const activeFrames = framesInSpans(fullRead.activeFrames, visible);
          spans = intersectSpans(fullRead.spans, visible);
          const samples = fullRead.samples === undefined ? undefined : framesInSpans(fullRead.samples, visible);
          sourceTimes = Object.fromEntries(activeFrames.map((at, index) => {
            const source = samples?.[index];
            return [at.frame, source === undefined ? exactTemporalZero() : projectNleTime(source.position)];
          }));
        }
      }
      return {
        kind: "canvas", id: elementId, spans, style: domainStyle(domain),
        program: node.visual,
        inputs: Object.entries(node.inputs).map(([name, input]) => ({ name, element: child(input) })),
        ...(controlPositions === undefined ? {} : { controlPositions }),
        ...(node.animatedParams === undefined ? {} : { animatedParams: node.animatedParams }),
        ...(sourceTimes === undefined ? {} : { sourceTimes }),
      };
    };
    return (density: number) => build(graph.root, density);
  };
  const root = sampledClock(program, outputPositions.map((position, frame) => ({
    frame, position: exactTemporalRational(position), sourceSide: "after",
  })), true)(scale);
  const left = (output.canvas.width - width * scale) / 2;
  const top = (output.canvas.height - height * scale) / 2;
  const fitted: HtmlPictureElement = scale === 1 && left === 0 && top === 0 ? root : {
    kind: "box", id: `${program.id}/output`, spans: whole,
    style: [
      { name: "position", value: "absolute" },
      { name: "left", value: `${left}px` },
      { name: "top", value: `${top}px` },
      { name: "width", value: `${width}px` },
      { name: "height", value: `${height}px` },
      { name: "overflow", value: "hidden" },
      { name: "transform-origin", value: "0 0" },
      { name: "transform", value: `scale(${scale})` },
    ],
    children: [root],
  };
  const input: HtmlPictureProgramInput = {
    id: program.id,
    frameRate: output.frameRate,
    frameCount,
    ...(output.frames === undefined ? {} : { outputFrames: output.frames,
      outputFrameCount: exactTemporalFrameCount(output.range === undefined ? program.domain.duration
        : subtractExactTemporalValues(output.range.end, output.range.start), output.frameRate) }),
    canvas: output.canvas,
    root: fitted,
  };
  if (cache !== undefined) {
    const template = indexTemplate(program, input, bindings, [...placementRecords.values()].flat(), sampling);
    for (const { part, element } of template.placements) output.onItemPlacement?.(part, element);
    cache.templates.delete(key);
    cache.templates.set(key, template);
    while (cache.templates.size > 8) cache.templates.delete(cache.templates.keys().next().value!);
    return template.html.program;
  }
  for (const { part, element } of [...placementRecords.values()].flat()) output.onItemPlacement?.(part, element);
  return compileHtmlPictureProgram(input);
}
