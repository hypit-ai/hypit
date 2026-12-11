import { joinPictureTemporalMode, type PictureNodeTemporalMode } from "./gpu-compositor.js";
import { htmlPictureRuntime } from "./picture-runtime.js";
import type { HtmlPictureDocument } from "./picture-program.js";
import {
  classifyVideoContainerTransport,
  verifyPictureInterpretation,
  type MediaResource,
  type VideoRenditionTransport,
} from "@hypit/media";
import { assertExactTemporalValue, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { assertHtmlPictureReconstruction } from "./reconstruction.js";
import type { HtmlArtifact, HtmlArtifactUsage, HtmlFrameSpan, HtmlProgram, HtmlVideoSource } from "./types.js";

const ARTIFACT_URI = /hypit-artifact:\/\/([A-Za-z][A-Za-z0-9._:-]*)/gu;
const IDENTITY = /^[A-Za-z][A-Za-z0-9._:-]*$/u;

function assertResource(value: MediaResource, label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || typeof value.address !== "string" || value.address.length === 0
    || typeof value.mediaType !== "string" || value.mediaType.length === 0
    || (value.size !== undefined && (!Number.isSafeInteger(value.size) || value.size < 0))) {
    throw new Error(`${label} is invalid.`);
  }
}

function assertSpan(value: HtmlFrameSpan, frameCount: number, label: string): void {
  if (!Number.isSafeInteger(value.startFrame) || !Number.isSafeInteger(value.endFrameExclusive)
    || value.startFrame < 0 || value.endFrameExclusive <= value.startFrame
    || value.endFrameExclusive > frameCount) throw new Error(`${label} is outside the Programme frame domain.`);
}

function assertUsage(value: HtmlArtifactUsage, frameCount: number, label: string): void {
  if (value.kind === "never" || value.kind === "always") return;
  if (value.kind !== "frames" || !Array.isArray(value.spans) || value.spans.length === 0) {
    throw new Error(`${label} is invalid.`);
  }
  let end = -1;
  for (const [index, span] of value.spans.entries()) {
    assertSpan(span, frameCount, `${label}.${index}`);
    if (span.startFrame < end) throw new Error(`${label} must contain ordered, disjoint spans.`);
    end = span.endFrameExclusive;
  }
}

export function htmlArtifactUrl(id: string): string {
  if (!IDENTITY.test(id)) throw new Error("HTML Programme Artifact id is invalid.");
  return `hypit-artifact://${id}`;
}

export function assertHtmlProgram(value: HtmlProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("HTML Programme must be an object.");
  if (!Number.isSafeInteger(value.frameRate.numerator) || value.frameRate.numerator <= 0
    || !Number.isSafeInteger(value.frameRate.denominator) || value.frameRate.denominator <= 0) {
    throw new Error("HTML Programme frame rate is invalid.");
  }
  if (!Number.isSafeInteger(value.frameCount) || value.frameCount <= 0) throw new Error("HTML Programme frame count is invalid.");
  if (!Number.isSafeInteger(value.canvas.width) || value.canvas.width <= 0
    || !Number.isSafeInteger(value.canvas.height) || value.canvas.height <= 0
    || typeof value.canvas.background !== "string" || value.canvas.background.length === 0) {
    throw new Error("HTML Programme canvas is invalid.");
  }
  const document = value.document;
  if (document === null || typeof document !== "object" || document.nodes[document.root] === undefined) {
    throw new Error("HTML Programme document is invalid.");
  }
  if (!Number.isSafeInteger(document.outputFrameCount) || document.outputFrameCount <= 0
    || (document.outputFrames === null ? document.outputFrameCount !== value.frameCount
      : !Array.isArray(document.outputFrames) || document.outputFrames.length !== value.frameCount
        || !document.outputFrames.every((frame, index, frames) => Number.isSafeInteger(frame) && frame >= 0
          && frame < document.outputFrameCount && (index === 0 || frame > frames[index - 1]!)))) {
    throw new Error("HTML Programme logical output clock is invalid.");
  }
  const seen = new Set<string>();
  const visit = (id: string): void => {
    const node = document.nodes[id];
    if (node === undefined || seen.has(id) || typeof node.html !== "string" || !Array.isArray(node.children)) {
      throw new Error(`HTML Programme node ${id} is missing or repeated.`);
    }
    seen.add(id);
    node.children.forEach(visit);
  };
  visit(document.root);
  if (seen.size !== Object.keys(document.nodes).length) throw new Error("HTML Programme contains unreachable nodes.");
  const artifactIds = new Set<string>();
  for (const artifact of value.artifacts) {
    if (!IDENTITY.test(artifact.id) || artifactIds.has(artifact.id)) throw new Error(`HTML Programme Artifact ${artifact.id} is invalid or repeated.`);
    artifactIds.add(artifact.id);
    assertResource(artifact.resource, `HTML Programme Artifact ${artifact.id}`);
    assertUsage(artifact.usage, value.frameCount, `HTML Programme Artifact ${artifact.id} usage`);
    if (artifact.kind === "picture") verifyPictureInterpretation(artifact.picture,
      `HTML Programme Artifact ${artifact.id} Picture`);
  }
  const referenced = new Set([
    ...[...JSON.stringify(value.document).matchAll(ARTIFACT_URI)].map((match) => match[1]!),
    ...value.videoSources.map((source) => source.artifactId),
  ]);
  if (referenced.size !== artifactIds.size || [...referenced].some((id) => !artifactIds.has(id))) {
    throw new Error("HTML Programme Artifact placeholders do not match its declared dependencies.");
  }
  const sourceIds = new Set<string>();
  for (const source of value.videoSources) {
    if (!IDENTITY.test(source.id) || sourceIds.has(source.id) || !IDENTITY.test(source.elementId)
      || !IDENTITY.test(source.artifactId) || !artifactIds.has(source.artifactId)) {
      throw new Error(`HTML Programme Video Source ${source.id} is invalid or repeated.`);
    }
    sourceIds.add(source.id);
    assertResource(source.resource, `HTML Programme Video Source ${source.id}`);
    if (!Number.isSafeInteger(source.interpretation.codedWidth) || source.interpretation.codedWidth <= 0
      || !Number.isSafeInteger(source.interpretation.codedHeight) || source.interpretation.codedHeight <= 0
      || !Number.isSafeInteger(source.interpretation.sampleAspectRatio.numerator)
      || source.interpretation.sampleAspectRatio.numerator <= 0
      || !Number.isSafeInteger(source.interpretation.sampleAspectRatio.denominator)
      || source.interpretation.sampleAspectRatio.denominator <= 0
      || ![0, 90, 180, 270].includes(source.interpretation.rotationDegrees)) {
      throw new Error(`HTML Programme Video Source ${source.id} interpretation is invalid.`);
    }
    verifyPictureInterpretation(source.interpretation.picture,
      `HTML Programme Video Source ${source.id} Picture`);
    if (!Number.isSafeInteger(source.streamIndex) || source.streamIndex < 0
      || source.sourceFrames.length !== value.frameCount) throw new Error(`HTML Programme Video Source ${source.id} plan is invalid.`);
    assertExactTemporalValue(source.presentationStart, `HTML Programme Video Source ${source.id} presentation start`);
    assertUsage(source.usage, value.frameCount, `HTML Programme Video Source ${source.id} usage`);
    if (source.reconstruction !== undefined) assertHtmlPictureReconstruction(source.reconstruction);
    for (const [frame, sample] of source.sourceFrames.entries()) {
      if (sample !== null) {
        assertExactTemporalValue(sample.position, `HTML Programme Video Source ${source.id} frame ${frame}`);
        if (sample.side !== "before" && sample.side !== "after") {
          throw new Error(`HTML Programme Video Source ${source.id} frame ${frame} side is invalid.`);
        }
      }
    }
  }
}

function overlaps(usage: HtmlArtifactUsage, selection?: readonly HtmlFrameSpan[]): boolean {
  return usage.kind === "always" || usage.kind === "frames"
    && (selection === undefined || usage.spans.some((left) => selection.some((right) =>
      left.startFrame < right.endFrameExclusive && right.startFrame < left.endFrameExclusive)));
}

export function selectHtmlArtifacts(program: HtmlProgram, selection?: readonly HtmlFrameSpan[]): readonly HtmlArtifact[] {
  assertHtmlProgram(program);
  return program.artifacts.filter((artifact) => overlaps(artifact.usage, selection));
}

export function selectHtmlVideoSources(program: HtmlProgram, selection?: readonly HtmlFrameSpan[]): readonly HtmlVideoSource[] {
  assertHtmlProgram(program);
  return program.videoSources.filter((source) => overlaps(source.usage, selection));
}

/** Authoritative temporal execution mode for a compiled Picture Programme over an optional frame range. */
export function programTemporalMode(program: HtmlProgram, range?: HtmlFrameSpan): PictureNodeTemporalMode {
  const segments = program.document.segments;
  if (segments === undefined || segments.length === 0) return program.document.compositor.temporal;
  let mode: PictureNodeTemporalMode = "static";
  for (const seg of segments) {
    if (range !== undefined && (seg.endFrameExclusive <= range.startFrame || seg.startFrame >= range.endFrameExclusive)) {
      continue;
    }
    mode = joinPictureTemporalMode(mode, seg.temporal);
    if (mode === "sequential") return mode;
  }
  return mode;
}

export type HtmlProgramVideoSourceState = {
  readonly id: string;
  readonly url: string;
  readonly transport: VideoRenditionTransport;
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation: HtmlVideoSource["interpretation"];
  readonly frames: HtmlVideoSource["sourceFrames"];
  readonly reconstruction?: "sided" | "nearest";
};

export type HtmlProgramVideoSourceOverride = {
  readonly url?: string;
  readonly transport?: VideoRenditionTransport;
  readonly streamIndex?: number;
  readonly presentationStart?: ExactTemporalValue;
  readonly interpretation?: HtmlVideoSource["interpretation"];
};

export type HtmlProgramState = {
  readonly frameRate: HtmlProgram["frameRate"];
  readonly frameCount: number;
  readonly canvas: HtmlProgram["canvas"];
  readonly document: HtmlPictureDocument;
  readonly sources: readonly HtmlProgramVideoSourceState[];
};

export type HtmlProgramUpdate = {
  readonly baseRevision: number;
  readonly revision: number;
  readonly state: Partial<Omit<HtmlProgramState, "document">>;
  readonly document: Partial<Omit<HtmlPictureDocument, "nodes" | "spans" | "styles" | "transfers" | "transforms">>;
  readonly transfers: {
    readonly length: number;
    readonly changes: readonly {
      readonly index: number;
      readonly set: Partial<HtmlPictureDocument["transfers"][number]>;
      readonly remove: readonly (keyof HtmlPictureDocument["transfers"][number])[];
    }[];
  };
  readonly spans: { readonly upsert: Readonly<Record<string, readonly HtmlFrameSpan[]>>; readonly remove: readonly string[] };
  readonly transforms: { readonly upsert: Readonly<Record<string, string>>; readonly remove: readonly string[] };
  readonly styles: { readonly upsert: Readonly<Record<string, string>>; readonly remove: readonly string[] };
  readonly nodes: { readonly upsert: HtmlPictureDocument["nodes"]; readonly remove: readonly string[] };
};

const incrementalPrograms = new WeakMap<HtmlProgram, WeakRef<HtmlProgram>>();
/** Record a successor constructed and locally validated by the HTML record compiler. */
export function recordHtmlProgramSuccessor(previous: HtmlProgram, next: HtmlProgram): void {
  incrementalPrograms.set(next, new WeakRef(previous));
}

function equalValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object"
    || Array.isArray(left) !== Array.isArray(right)) return false;
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>;
  const keys = Object.keys(a).filter(key => a[key] !== undefined);
  return keys.length === Object.keys(b).filter(key => b[key] !== undefined).length
    && keys.every(key => equalValue(a[key], b[key]));
}

export function diffHtmlProgramState(previous: HtmlProgramState, next: HtmlProgramState,
  baseRevision: number, revision: number): HtmlProgramUpdate {
  if (!Number.isSafeInteger(baseRevision) || !Number.isSafeInteger(revision) || revision <= baseRevision) {
    throw new Error("HTML Programme update revisions are invalid.");
  }
  const changed = (left: unknown, right: unknown) => !equalValue(left, right);
  const upsert = Object.fromEntries(Object.entries(next.document.nodes).filter(([id, node]) => changed(previous.document.nodes[id], node)));
  return {
    baseRevision, revision,
    state: Object.fromEntries(Object.entries(next).filter(([key, value]) => key !== "document"
      && changed(previous[key as keyof HtmlProgramState], value))),
    document: Object.fromEntries(Object.entries(next.document).filter(([key, value]) => key !== "nodes" && key !== "spans" && key !== "styles" && key !== "transfers" && key !== "transforms"
      && changed(previous.document[key as keyof HtmlPictureDocument], value))),
    transfers: {
      length: next.document.transfers.length,
      changes: next.document.transfers.flatMap((value, index) => {
        const before = previous.document.transfers[index];
        if (!changed(before, value)) return [];
        return [{ index,
          set: Object.fromEntries(Object.entries(value).filter(([key, stage]) => stage !== undefined && changed(before?.[key as keyof typeof value], stage))),
          remove: Object.keys(before ?? {}).filter(key => value[key as keyof typeof value] === undefined) as (keyof typeof value)[],
        }];
      }),
    },
    spans: {
      upsert: Object.fromEntries(Object.entries(next.document.spans).filter(([id, value]) => changed(previous.document.spans[id], value))),
      remove: Object.keys(previous.document.spans).filter(id => next.document.spans[id] === undefined),
    },
    transforms: {
      upsert: Object.fromEntries(Object.entries(next.document.transforms).filter(([id, value]) => previous.document.transforms[id] !== value)),
      remove: Object.keys(previous.document.transforms).filter(id => next.document.transforms[id] === undefined),
    },
    styles: {
      upsert: Object.fromEntries(Object.entries(next.document.styles).filter(([id, value]) => previous.document.styles[id] !== value)),
      remove: Object.keys(previous.document.styles).filter(id => next.document.styles[id] === undefined),
    },
    nodes: { upsert, remove: Object.keys(previous.document.nodes).filter(id => next.document.nodes[id] === undefined) },
  };
}

/** Resource bindings and unchanged execution records survive author revisions within one origin. */
export class HtmlProgramMaterializer {
  readonly #validated = new WeakSet<HtmlProgram>();
  #sources = new WeakMap<HtmlProgram["videoSources"], HtmlProgramState["sources"]>();
  #addresses = new Map<string, string>();
  #records = new WeakMap<object, unknown>();
  materialize(
    program: HtmlProgram,
    resolve: (resource: MediaResource, id: string) => string,
    resolveVideoSource?: (source: HtmlVideoSource, baseUrl: string) => HtmlProgramVideoSourceOverride | undefined,
  ): HtmlProgramState {
    if (!this.#validated.has(program)) {
      const predecessor = incrementalPrograms.get(program)?.deref();
      if (predecessor === undefined || !this.#validated.has(predecessor)) assertHtmlProgram(program);
      this.#validated.add(program);
    }
    const encodeUrl = (value: string): string => value.replace(/[\s"'<>\\]/gu, char => [...new TextEncoder().encode(char)]
      .map(byte => `%${byte.toString(16).padStart(2, "0").toUpperCase()}`).join(""));
    const addresses = new Map(program.artifacts.map(artifact => [artifact.id, encodeUrl(resolve(artifact.resource, artifact.id))]));
    let addressChanged = false;
    for (const [id, address] of addresses) {
      const prior = this.#addresses.get(id);
      if (prior !== undefined && prior !== address) { addressChanged = true; break; }
    }
    if (addressChanged) {
      this.#records = new WeakMap();
      this.#sources = new WeakMap();
      this.#addresses = new Map(addresses);
    } else {
      for (const [id, address] of addresses) this.#addresses.set(id, address);
    }
    const replace = (value: unknown, markup = false): unknown => {
      if (typeof value === "string") return value.replace(ARTIFACT_URI, (_value, id: string) => {
        const address = addresses.get(id);
        if (address === undefined) throw new Error(`HTML Programme Artifact ${id} is undeclared.`);
        return markup ? address.replaceAll("&", "&amp;") : address;
      });
      if (value !== null && typeof value === "object") {
        const held = this.#records.get(value);
        if (held !== undefined) return held;
        const converted = Array.isArray(value) ? value.map(child => replace(child))
          : Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replace(child, key === "html")]));
        this.#records.set(value, converted);
        return converted;
      }
      return value;
    };
    let sources = resolveVideoSource === undefined ? this.#sources.get(program.videoSources) : undefined;
    if (sources === undefined) {
      sources = program.videoSources.map(source => {
        const baseUrl = addresses.get(source.artifactId);
        if (baseUrl === undefined) throw new Error(`HTML Programme Video Source ${source.id} Artifact ${source.artifactId} is undeclared.`);
        const override = resolveVideoSource?.(source, baseUrl);
        const url = override?.url === undefined ? baseUrl : encodeUrl(override.url);
        const interpretation = override?.interpretation ?? source.interpretation;
        const transport = override?.transport ?? classifyVideoContainerTransport({
          mediaType: source.resource.mediaType,
          address: source.resource.address,
          alphaMode: interpretation.picture.alphaMode,
          bitDepth: interpretation.picture.bitDepth,
          colorTransfer: interpretation.picture.colorTransfer,
        });
        return {
          id: source.id,
          url,
          transport,
          streamIndex: override?.streamIndex ?? source.streamIndex,
          presentationStart: override?.presentationStart ?? source.presentationStart,
          interpretation,
          frames: source.sourceFrames,
          ...(source.reconstruction === undefined ? {} : { reconstruction: source.reconstruction.kind }),
        };
      });
      if (resolveVideoSource === undefined) this.#sources.set(program.videoSources, sources);
    }
    return {
      frameRate: program.frameRate, frameCount: program.frameCount, canvas: program.canvas,
      document: replace(program.document) as HtmlPictureDocument,
      sources,
    };
  }
}

export function materializeHtmlProgramState(
  program: HtmlProgram,
  resolve: (resource: MediaResource, id: string) => string,
  resolveVideoSource?: (source: HtmlVideoSource, baseUrl: string) => HtmlProgramVideoSourceOverride | undefined,
): HtmlProgramState {
  return new HtmlProgramMaterializer().materialize(program, resolve, resolveVideoSource);
}

export function htmlProgramDocument(state: HtmlProgramState): string {
  const expand = (id: string): string => state.document.nodes[id]!.html.replace(
    /<template data-hypit-child="([^"]+)"><\/template>/gu, (_match, child: string) => expand(child));
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark"><style id="hypit-program-style"></style></head><body><div id="hypit-program"><canvas id="hypit-presentation" width="${state.canvas.width}" height="${state.canvas.height}"></canvas><div id="hypit-scene" aria-hidden="true">${expand(state.document.root)}</div></div><script>let state=${JSON.stringify(state).replaceAll("<", "\\u003c")};${htmlPictureRuntime}</script></body></html>`;
}

export function materializeHtmlProgram(program: HtmlProgram, resolve: (resource: MediaResource, id: string) => string): string {
  return htmlProgramDocument(materializeHtmlProgramState(program, resolve));
}

export function sealHtmlProgram(value: HtmlProgram): HtmlProgram {
  assertHtmlProgram(value);
  return structuredClone(value);
}
