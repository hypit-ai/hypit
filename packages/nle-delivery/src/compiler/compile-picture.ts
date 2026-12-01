import { fitNlePictureContent, nlePicturePlacement, projectNleTime, sampleNleLayoutSource, type NlePictureLayout } from "@hypit/nle";
import { occurrenceParentRange } from "./occurrence.js";
import { pictureFramePositions } from "./output.js";
import { pictureNodeSpatialDomains } from "./picture.js";
import { invertSpatialMap, type LocalSpatialDomain, type SpatialMap } from "./spatial.js";
import type { CompilationGraph, NlePicturePlacementPart, Occurrence, PictureLayoutRead } from "./types.js";
import {
  compileHtmlPictureProgram,
  type HtmlCanvas,
  type HtmlFrameRate,
  type HtmlFrameSpan,
  type HtmlPictureElement,
  type HtmlPictureReconstruction,
  type HtmlPictureStyle,
  type HtmlProgram,
  type HtmlVisual,
} from "@hypit/html-program";
import {
  addRational, compareExactTemporalValues, compareRational, createRationalTemporalMapEvaluator,
  exactTemporalRational, exactTemporalZero, projectTemporalMapSample, subtractRational,
  type ExactTemporalValue, type RationalTemporalMapEvaluation, type TemporalRange,
} from "@hypit/temporal/algebra";
import type { ResolvedMedia } from "@hypit/media";

function domainStyle(domain: LocalSpatialDomain, sizedDomain?: string): readonly HtmlPictureStyle[] {
  return [
    { name: "position", value: "absolute" },
    { name: "left", value: "0" },
    { name: "top", value: "0" },
    { name: "width", value: domain.id === sizedDomain ? `var(--hypit-layout-width,${domain.region.width}px)` : `${domain.region.width}px` },
    { name: "height", value: domain.id === sizedDomain ? `var(--hypit-layout-height,${domain.region.height}px)` : `${domain.region.height}px` },
    { name: "transform-origin", value: "0 0" },
  ];
}

function cssTransform(value: SpatialMap): string {
  const inverted = invertSpatialMap(value);
  const transform = inverted.transform;
  const source = value.source.region;
  const target = value.target.region;
  const x = transform.xx * source.x + transform.xy * source.y + transform.tx - target.x;
  const y = transform.yx * source.x + transform.yy * source.y + transform.ty - target.y;
  return `matrix(${transform.xx},${transform.yx},${transform.xy},${transform.yy},${x},${y})`;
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

export function compilePicture(
  program: CompilationGraph,
  output: { readonly frameRate: HtmlFrameRate; readonly canvas: HtmlCanvas;
    readonly range?: TemporalRange; readonly frames?: readonly number[];
    readonly onItemPlacement?: (part: NlePicturePlacementPart, element: string) => void },
): HtmlProgram {
  if (program.picture === undefined || program.pictureDomain === undefined) {
    throw new Error("HTML compilation requires Picture output.");
  }
  const outputPositions = pictureFramePositions(program, output.frameRate, output.range, output.frames);
  const frameCount = outputPositions.length;
  if (!Number.isSafeInteger(frameCount) || frameCount <= 0) throw new Error("HTML output frame count is invalid.");
  const { width, height } = program.pictureDomain.region;
  const scale = Math.min(output.canvas.width / width, output.canvas.height / height);
  let serial = 0;
  const id = (kind: string): string => `${kind}-${++serial}`;
  const whole: readonly HtmlFrameSpan[] = [{ startFrame: 0, endFrameExclusive: frameCount }];
  const spatialDomains = new Map<CompilationGraph, ReturnType<typeof pictureNodeSpatialDomains>>();
  const outputGrid = <T>(samples: readonly SampledFrame[], read: (sample: SampledFrame) => T | null): (T | null)[] => {
    const frames = Array<T | null>(frameCount).fill(null);
    for (const sample of samples) frames[sample.frame] = read(sample);
    return frames;
  };
  const sampledClock = (childProgram: CompilationGraph, positions: readonly SampledFrame[],
    rootScope = false) => {
    const program = childProgram;
    const graph = program.picture!;
    let domains = spatialDomains.get(program);
    if (domains === undefined) {
      domains = pictureNodeSpatialDomains(graph, program);
      spatialDomains.set(program, domains);
    }
    const localDomains = domains;
    const active = rootScope ? whole : activeSpans(positions);
    const notify = rootScope ? output.onItemPlacement : undefined;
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
    const occurrenceClock = (occurrence: Occurrence) => {
      const offset = subtractRational(exactTemporalRational(occurrence.placement.active.start),
        exactTemporalRational(occurrence.placement.start));
      return (sample: SampledFrame) => addRational(sample.position, offset);
    };
    const pictureReads = new Map<string, PictureFrames>();
    const readPicture = (occurrence: Occurrence): PictureFrames => {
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
    const visualElement = (
      elementId: string,
      visual: HtmlVisual,
      domain: LocalSpatialDomain,
      spans: readonly HtmlFrameSpan[],
      slots: readonly { readonly name: string; readonly element: HtmlPictureElement }[] = [],
      controls?: Readonly<Record<string, readonly (ExactTemporalValue | null)[]>>,
      sizedDomain?: string,
    ): HtmlPictureElement => {
      return {
        kind: "program",
        id: elementId,
        spans,
        style: domainStyle(domain, sizedDomain),
        program: visual,
        slots,
        ...(controls === undefined ? {} : { controlPositions: controls }),
      };
    };
    const mediaElement = (
      media: ResolvedMedia,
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
    const layouts = new Map<PictureLayoutRead, readonly { frame: number; layout: NlePictureLayout }[]>();
    const readLayout = (read: PictureLayoutRead) => {
      const cached = layouts.get(read);
      if (cached !== undefined) return cached;
      const evaluate = createRationalTemporalMapEvaluator(read.mapping);
      const result = positions.flatMap(at => {
        const sample = evaluate(at.position, at.sourceSide);
        return sample === undefined ? [] : [{ frame: at.frame, layout: sampleNleLayoutSource(read.source, sample.position, sample.sourceSide) }];
      });
      layouts.set(read, result);
      return result;
    };
    const build = (nodeId: string, density: number, sizedDomain?: string, snapshots?: ReadonlyMap<string, string>): HtmlPictureElement => {
      const node = graph.nodes[nodeId]!;
      const domain = localDomains.get(nodeId)!;
      const elementId = id(`picture-${node.kind}`);
      const child = (input: string, scale = density, sized = sizedDomain) => build(input, scale, sized, snapshots);
      const raster = () => {
        const size = { width: domain.region.width, height: domain.region.height };
        return {
          id: elementId, spans: active, style: domainStyle(domain, sizedDomain), size,
          ...(domain.id === sizedDomain ? { rasterDensity: density } : {}),
          raster: { width: Math.max(1, Math.round(size.width * density)), height: Math.max(1, Math.round(size.height * density)) },
        };
      };
      const snapshot = snapshots?.get(nodeId);
      if (snapshot !== undefined) return { ...raster(), kind: "raster-reference", snapshot };
      const part = graph.placements?.[nodeId];
      if (part?.kind === "bounds") notify?.(part, elementId);
      if (node.kind === "transparent") return { kind: "box", id: elementId, spans: [], style: domainStyle(domain, sizedDomain), children: [] };
      if (node.kind === "composition") {
        const evaluate = createRationalTemporalMapEvaluator(node.mapping);
        const start = exactTemporalRational(node.start);
        const samples = positions.flatMap(at => {
          const sample = evaluate(subtractRational(at.position, start), at.sourceSide);
          return sample === undefined ? [] : [{ ...sample, frame: at.frame }];
        });
        const spans = activeSpans(samples);
        return {
          kind: "box", id: elementId, spans,
          style: [...domainStyle(domain, sizedDomain), { name: "overflow", value: "hidden" }],
          children: spans.length === 0 ? [] : [sampledClock(node.child, samples)(density)],
        };
      }
      if (node.kind === "use") {
        const occurrence = program.occurrences[node.occurrence]!;
        const { content, picture } = occurrence;
        const read = readPicture(occurrence);
        if (content.kind === "media") {
          return mediaElement(content.media, elementId, domain, read,
            picture?.kind === "signal" ? picture.reconstruction : undefined);
        }
        const context = picture?.component;
        const element = {
          kind: "program" as const, id: elementId, spans: read.spans, style: domainStyle(domain),
          program: content.visual, slots: [],
        };
        if (content.visual.setup === undefined) return element;
        if (context === undefined) throw new Error(`Component Picture ${occurrence.id} has no occurrence context.`);
        const local = occurrenceClock(occurrence);
        const evaluate = context.clock === undefined ? undefined : createRationalTemporalMapEvaluator(context.clock);
        const layouts = context.layout === undefined ? undefined : new Map(readLayout(context.layout)
          .map(({ frame, layout }) => [frame, { width: layout.width, height: layout.height }]));
        const frames = Object.fromEntries(read.activeFrames.map((at, index) => {
          const position = local(at);
          const item = evaluate === undefined ? position : evaluate(position, at.sourceSide)?.position;
          if (item === undefined) throw new Error(`Component Picture ${occurrence.id} has no Item time at frame ${at.frame}.`);
          const source = read.samples?.[index];
          const frame = layouts?.get(at.frame);
          if (layouts !== undefined && frame === undefined) {
            throw new Error(`Component Picture ${occurrence.id} has no Layout sample at frame ${at.frame}.`);
          }
          return [at.frame, {
            source: source === undefined ? exactTemporalZero() : projectNleTime(source.position),
            item: projectNleTime(item),
            ...(frame === undefined ? {} : { frame }),
          }];
        }));
        return { ...element, component: { itemDuration: context.itemDuration, frame: context.frame, frames } };
      }
      if (node.kind === "over") return {
        kind: "box", id: elementId, spans: active, style: domainStyle(domain, sizedDomain), children: node.inputs.map(input => child(input)),
      };
      if (node.kind === "restrict") return {
        kind: "box", id: elementId, spans: spansForRange(node.range), style: domainStyle(domain, sizedDomain), children: [child(node.input)],
      };
      if (node.kind === "crop") {
        const source = localDomains.get(node.input)!.region;
        const x = node.region.x - source.x;
        const y = node.region.y - source.y;
        const offset = id("crop-offset");
        if (part?.kind === "bounds") notify?.(part, offset);
        return {
          kind: "box", id: elementId, spans: whole,
          style: [...domainStyle(domain, sizedDomain), { name: "overflow", value: "hidden" }],
          children: [{
            kind: "box", id: offset, spans: whole,
            style: [
              { name: "position", value: "absolute" }, { name: "left", value: `${x}px` }, { name: "top", value: `${y}px` },
              { name: "width", value: `${node.region.width}px` }, { name: "height", value: `${node.region.height}px` },
              { name: "overflow", value: "hidden" },
            ],
            children: [{
              kind: "box", id: id("crop-source"), spans: whole,
              style: [
                { name: "position", value: "absolute" }, { name: "left", value: `${-x}px` }, { name: "top", value: `${-y}px` },
                { name: "width", value: `${source.width}px` }, { name: "height", value: `${source.height}px` },
              ], children: [child(node.input)],
            }],
          }],
        };
      }
      if (node.kind === "layout-fit" || node.kind === "layout-place") {
        const samples = readLayout(node.read);
        const from = localDomains.get(node.input)!;
        const place = node.kind === "layout-place";
        const changes = (styles: (layout: NlePictureLayout) => readonly HtmlPictureStyle[]) => samples.flatMap(({ frame, layout }, index) => {
          const previous = samples[index - 1];
          return previous?.frame === frame - 1 && previous.layout === layout ? [] : [{ frame, style: styles(layout) }];
        });
        const transform = changes(layout => {
          if (node.kind === "layout-place") {
            const [xx, yx, xy, yy, tx, ty] = nlePicturePlacement(layout);
            return [
              { name: "transform", value: `matrix(${xx},${yx},${xy},${yy},${tx - domain.region.x},${ty - domain.region.y})` },
              { name: "--hypit-layout-width", value: `${layout.width}px` },
              { name: "--hypit-layout-height", value: `${layout.height}px` },
            ];
          }
          const content = fitNlePictureContent({ ...layout, x: 0, y: 0 }, node.sample);
          const xScale = content.width / node.sample.width;
          const yScale = content.height / node.sample.height;
          const x = content.x - (node.sample.x - from.region.x) * xScale;
          const y = content.y - (node.sample.y - from.region.y) * yScale;
          return [{ name: "transform", value: `matrix(${xScale},0,0,${yScale},${x},${y})` }];
        });
        const sourceDensity = node.kind === "layout-fit" ? samples.reduce((scale, { layout }) => {
          const content = fitNlePictureContent({ ...layout, x: 0, y: 0 }, node.sample);
          return Math.max(scale, density * Math.max(content.width / node.sample.width, content.height / node.sample.height));
        }, density) : density;
        return {
          kind: "box", id: elementId, spans: activeSpans(samples),
          style: domainStyle(domain, sizedDomain),
          ...(place ? {} : { frameStyles: changes(layout => [{ name: "overflow", value: layout.fit === "cover" ? "hidden" : "visible" }]) }),
          children: [{
            kind: "box", id: id("layout-transform"), spans: whole,
            style: [{ name: "position", value: "absolute" }, { name: "left", value: "0" },
              { name: "top", value: "0" }, { name: "transform-origin", value: "0 0" }],
            frameStyles: transform,
            children: [build(node.input, sourceDensity, place ? from.id : sizedDomain, snapshots)],
          }],
        };
      }
      if (node.kind === "remap") {
        const transform = `${elementId}:transform`;
        if (part?.kind === "position" || part?.kind === "fit") notify?.(part, transform);
        if (part?.kind === "fit") notify?.({ item: part.item, kind: "bounds" }, elementId);
        const { xx, xy, yx, yy } = invertSpatialMap(node.mapping).transform;
        const sourceDensity = density * Math.max(Math.hypot(xx, yx), Math.hypot(xy, yy));
        return {
          kind: "box", id: elementId, spans: active, style: domainStyle(domain, sizedDomain),
          children: [{
            kind: "box", id: transform, spans: whole,
            style: [
              { name: "position", value: "absolute" },
              { name: "left", value: "0" },
              { name: "top", value: "0" },
              { name: "transform-origin", value: "0 0" },
              { name: "transform", value: cssTransform(node.mapping) },
            ],
            children: [child(node.input, sourceDensity)],
          }],
        };
      }
      if (node.kind === "alpha-mask") return {
        ...raster(), kind: "alpha-mask", content: child(node.content), matte: child(node.matte),
      };
      if (node.kind === "rgb-transfer") return {
        ...raster(), kind: "rgb-transfer", content: child(node.input), transfer: node.transfer,
      };
      if (node.kind === "alpha-mix") {
        const spans = node.ranges.flatMap(spansForRange).sort((left, right) => left.startFrame - right.startFrame);
        const content = child(node.input);
        if (spans.length === 0) return content;
        const effectInputs = new Map(snapshots).set(node.input, elementId);
        const windowed = (element: HtmlPictureElement): HtmlPictureElement => ({
          kind: "box", id: id("picture-mix-window"), spans, style: domainStyle(domain, sizedDomain), children: [element],
        });
        return {
          ...raster(), kind: "alpha-mix", content,
          effect: windowed(build(node.effect, density, sizedDomain, effectInputs)), matte: windowed(child(node.matte)),
        };
      }
      const controls = Object.entries(node.controlMappings).map(([name, mapping]) => ({
        name, evaluate: createRationalTemporalMapEvaluator(mapping), positions: Array<ExactTemporalValue | null>(frameCount).fill(null),
      }));
      if (controls.length > 0) {
        for (const at of positions) {
          const observed = controls.map(control => control.evaluate(at.position, at.sourceSide)?.position);
          if (observed.some(position => position === undefined)) continue;
          for (const [index, control] of controls.entries()) control.positions[at.frame] = projectNleTime(observed[index]!);
        }
      }
      return visualElement(elementId, node.visual, domain, active,
        Object.entries(node.inputs).map(([name, input]) => ({ name, element: child(input) })),
        Object.fromEntries(controls.map(control => [control.name, control.positions])), sizedDomain);
    };
    return (density: number) => build(graph.root, density);
  };
  const root = sampledClock(program, outputPositions.map((position, frame) => ({
    frame, position: exactTemporalRational(position), sourceSide: "after",
  })), true)(scale);
  const left = (output.canvas.width - width * scale) / 2;
  const top = (output.canvas.height - height * scale) / 2;
  const fitted: HtmlPictureElement = scale === 1 && left === 0 && top === 0 ? root : {
    kind: "box", id: id("output"), spans: whole,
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
  return compileHtmlPictureProgram({
    id: program.id,
    frameRate: output.frameRate,
    frameCount,
    ...(output.frames === undefined ? {} : { outputFrames: output.frames }),
    canvas: output.canvas,
    root: fitted,
  });
}
