import { joinPictureTemporalMode, type PictureNodeTemporalMode } from "./gpu-compositor.js";
import { compositorNodeArtifactUrls, rewriteCompositorNodeArtifactUrls } from "./node-descriptors.js";
import type { PictureDocument } from "./picture-program.js";
import {
  verifyPictureInterpretation,
  type MediaResource,
  type VideoPackedAlpha,
  type VideoRenditionTransport,
} from "@hypit/media";
import { assertExactTemporalValue, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { assertPictureReconstruction } from "./reconstruction.js";
import { compositorTemporalFrameRadius } from "./temporal-footprint.js";
import { assertPictureTimeMap, type PictureTimeMap } from "./time-map.js";
import type { PictureArtifact, PictureArtifactUsage, PictureFrameSpan, PictureProgram, PictureVideoSource } from "./types.js";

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

function assertSpan(value: PictureFrameSpan, frameCount: number, label: string): void {
  if (!Number.isSafeInteger(value.startFrame) || !Number.isSafeInteger(value.endFrameExclusive)
    || value.startFrame < 0 || value.endFrameExclusive <= value.startFrame
    || value.endFrameExclusive > frameCount) throw new Error(`${label} is outside the Programme frame domain.`);
}

function assertUsage(value: PictureArtifactUsage, frameCount: number, label: string): void {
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

export function pictureArtifactUrl(id: string): string {
  if (!IDENTITY.test(id)) throw new Error("Picture Programme Artifact id is invalid.");
  return `hypit-artifact://${id}`;
}

/** Collect all `hypit-artifact://` IDs referenced in the 4 authoritative document URL slots (zero full-tree stringify). */
export function collectDocumentArtifactIds(
  document: Pick<PictureDocument, "fonts" | "entries" | "compositor">,
): Set<string> {
  const referenced = new Set<string>();
  const collect = (url: string): void => {
    for (const match of url.matchAll(ARTIFACT_URI)) {
      referenced.add(match[1]!);
    }
  };
  for (const font of document.fonts) collect(font.url);
  for (const entry of document.entries) {
    for (const url of Object.values(entry.resources)) collect(url);
  }
  for (const node of Object.values(document.compositor.nodes)) {
    for (const url of compositorNodeArtifactUrls(node)) collect(url);
  }
  return referenced;
}

export function assertPictureProgram(value: PictureProgram): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Picture Programme must be an object.");
  if (!Number.isSafeInteger(value.frameRate.numerator) || value.frameRate.numerator <= 0
    || !Number.isSafeInteger(value.frameRate.denominator) || value.frameRate.denominator <= 0) {
    throw new Error("Picture Programme frame rate is invalid.");
  }
  if (!Number.isSafeInteger(value.frameCount) || value.frameCount <= 0) throw new Error("Picture Programme frame count is invalid.");
  if (!Number.isSafeInteger(value.canvas.width) || value.canvas.width <= 0
    || !Number.isSafeInteger(value.canvas.height) || value.canvas.height <= 0
    || typeof value.canvas.background !== "string" || value.canvas.background.length === 0) {
    throw new Error("Picture Programme canvas is invalid.");
  }
  const document = value.document;
  if (document === null || typeof document !== "object"
    || document.compositor === null || typeof document.compositor !== "object"
    || document.compositor.nodes[document.compositor.root] === undefined) {
    throw new Error("Picture Programme document is invalid.");
  }
  if (!Array.isArray(document.fonts)) {
    throw new Error("Picture Programme fonts table is invalid.");
  }
  for (const font of document.fonts) {
    if (font === null || typeof font !== "object"
      || typeof font.id !== "string" || font.id.length === 0
      || typeof font.family !== "string" || font.family.length === 0
      || typeof font.url !== "string" || font.url.length === 0) {
      throw new Error("Picture Programme font descriptor is invalid.");
    }
  }
  const artifactIds = new Set<string>();
  for (const artifact of value.artifacts) {
    if (!IDENTITY.test(artifact.id) || artifactIds.has(artifact.id)) throw new Error(`Picture Programme Artifact ${artifact.id} is invalid or repeated.`);
    artifactIds.add(artifact.id);
    assertResource(artifact.resource, `Picture Programme Artifact ${artifact.id}`);
    assertUsage(artifact.usage, value.frameCount, `Picture Programme Artifact ${artifact.id} usage`);
    if (artifact.kind === "picture") verifyPictureInterpretation(artifact.picture,
      `Picture Programme Artifact ${artifact.id} Picture`);
  }
  const referenced = collectDocumentArtifactIds(value.document);
  for (const source of value.videoSources) referenced.add(source.artifactId);
  if (referenced.size !== artifactIds.size || [...referenced].some((id) => !artifactIds.has(id))) {
    throw new Error("Picture Programme Artifact placeholders do not match its declared dependencies.");
  }
  const sourceIds = new Set<string>();
  for (const source of value.videoSources) {
    if (!IDENTITY.test(source.id) || sourceIds.has(source.id)
      || !IDENTITY.test(source.artifactId) || !artifactIds.has(source.artifactId)) {
      throw new Error(`Picture Programme Video Source ${source.id} is invalid or repeated.`);
    }
    sourceIds.add(source.id);
    assertResource(source.resource, `Picture Programme Video Source ${source.id}`);
    if (!Number.isSafeInteger(source.interpretation.codedWidth) || source.interpretation.codedWidth <= 0
      || !Number.isSafeInteger(source.interpretation.codedHeight) || source.interpretation.codedHeight <= 0
      || !Number.isSafeInteger(source.interpretation.sampleAspectRatio.numerator)
      || source.interpretation.sampleAspectRatio.numerator <= 0
      || !Number.isSafeInteger(source.interpretation.sampleAspectRatio.denominator)
      || source.interpretation.sampleAspectRatio.denominator <= 0
      || ![0, 90, 180, 270].includes(source.interpretation.rotationDegrees)) {
      throw new Error(`Picture Programme Video Source ${source.id} interpretation is invalid.`);
    }
    verifyPictureInterpretation(source.interpretation.picture,
      `Picture Programme Video Source ${source.id} Picture`);
    if (!Number.isSafeInteger(source.streamIndex) || source.streamIndex < 0) {
      throw new Error(`Picture Programme Video Source ${source.id} stream index is invalid.`);
    }
    assertExactTemporalValue(source.presentationStart, `Picture Programme Video Source ${source.id} presentation start`);
    assertUsage(source.usage, value.frameCount, `Picture Programme Video Source ${source.id} usage`);
    assertPictureTimeMap(source.sourceTime, `Picture Programme Video Source ${source.id} sourceTime`);
    if (source.sourceFrameRate !== undefined) {
      if (!Number.isSafeInteger(source.sourceFrameRate.numerator) || source.sourceFrameRate.numerator <= 0
        || !Number.isSafeInteger(source.sourceFrameRate.denominator) || source.sourceFrameRate.denominator <= 0) {
        throw new Error(`Picture Programme Video Source ${source.id} sourceFrameRate is invalid.`);
      }
    }
    if (source.reconstruction !== undefined) assertPictureReconstruction(source.reconstruction);
    if (source.packedAlpha !== undefined && source.packedAlpha !== "vertical-stack") {
      throw new Error(`Picture Programme Video Source ${source.id} packedAlpha is invalid.`);
    }
  }
}

function overlaps(usage: PictureArtifactUsage, selection?: readonly PictureFrameSpan[]): boolean {
  return usage.kind === "always" || usage.kind === "frames"
    && (selection === undefined || usage.spans.some((left) => selection.some((right) =>
      left.startFrame < right.endFrameExclusive && right.startFrame < left.endFrameExclusive)));
}

function expandSelectionForTemporalOperators(
  program: PictureProgram,
  selection?: readonly PictureFrameSpan[],
): readonly PictureFrameSpan[] | undefined {
  if (selection === undefined || selection.length === 0) return selection;
  const radius = compositorTemporalFrameRadius(program.document.compositor, program.frameRate);
  if (radius.back === 0 && radius.fwd === 0) return selection;
  return selection.map(span => ({
    startFrame: Math.max(0, span.startFrame - radius.back),
    endFrameExclusive: Math.min(program.frameCount, span.endFrameExclusive + radius.fwd),
  }));
}

export function selectPictureArtifacts(program: PictureProgram, selection?: readonly PictureFrameSpan[]): readonly PictureArtifact[] {
  assertPictureProgram(program);
  const expanded = expandSelectionForTemporalOperators(program, selection);
  return program.artifacts.filter((artifact) => overlaps(artifact.usage, expanded));
}

export type PictureProgramVideoSourceState = {
  readonly id: string;
  readonly url: string;
  readonly transport: VideoRenditionTransport;
  readonly streamIndex: number;
  readonly presentationStart: ExactTemporalValue;
  readonly interpretation: PictureVideoSource["interpretation"];
  readonly usage: PictureVideoSource["usage"];
  readonly sourceTime: PictureTimeMap;
  readonly sourceFrameRate?: PictureVideoSource["sourceFrameRate"];
  readonly reconstruction?: "nearest" | "frame-blend" | "optical-flow";
  readonly packedAlpha?: VideoPackedAlpha;
};

export type PictureProgramVideoSourceOverride = {
  readonly url?: string;
  readonly transport?: VideoRenditionTransport;
  readonly streamIndex?: number;
  readonly presentationStart?: ExactTemporalValue;
  readonly interpretation?: PictureVideoSource["interpretation"];
  readonly packedAlpha?: VideoPackedAlpha;
  /** True when the interactive preview rendition uses a lossy proxy instead of canonical delivery media. */
  readonly proxy?: boolean;
};

export type PictureProgramState = {
  readonly frameRate: PictureProgram["frameRate"];
  readonly frameCount: number;
  readonly canvas: PictureProgram["canvas"];
  readonly document: PictureDocument;
  readonly sources: readonly PictureProgramVideoSourceState[];
};

export type PictureProgramUpdate = {
  readonly baseRevision: number;
  readonly revision: number;
  readonly replace?: boolean;
  readonly state: Partial<Omit<PictureProgramState, "document">>;
  readonly document: Partial<Omit<PictureDocument, "spans" | "transfers">>;
  readonly transfers: {
    readonly length: number;
    readonly changes: readonly {
      readonly index: number;
      readonly set: Partial<PictureDocument["transfers"][number]>;
      readonly remove: readonly (keyof PictureDocument["transfers"][number])[];
    }[];
  };
  readonly spans: { readonly upsert: Readonly<Record<string, readonly PictureFrameSpan[]>>; readonly remove: readonly string[] };
};

const incrementalPrograms = new WeakMap<PictureProgram, WeakRef<PictureProgram>>();
/** Record a successor constructed and locally validated by the Picture program compiler. */
export function recordPictureProgramSuccessor(previous: PictureProgram, next: PictureProgram): void {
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

export function diffPictureProgramState(previous: PictureProgramState, next: PictureProgramState,
  baseRevision: number, revision: number): PictureProgramUpdate {
  if (!Number.isSafeInteger(baseRevision) || !Number.isSafeInteger(revision) || revision <= baseRevision) {
    throw new Error("Picture Programme update revisions are invalid.");
  }
  const changed = (left: unknown, right: unknown) => !equalValue(left, right);
  return {
    baseRevision, revision,
    state: Object.fromEntries(Object.entries(next).filter(([key, value]) => key !== "document"
      && changed(previous[key as keyof PictureProgramState], value))),
    document: Object.fromEntries(Object.entries(next.document).filter(([key, value]) => key !== "spans" && key !== "transfers"
      && changed(previous.document[key as keyof PictureDocument], value))),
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
  };
}

/**
 * Construct a self-contained full-replacement `PictureProgramUpdate` when the server's bounded
 * preview LRU no longer holds the client's baseline window. Preserves the live Worker GPU device,
 * OffscreenCanvas, and compiled shader cache while advancing revisions atomically.
 */
export function replacePictureProgramState(
  next: PictureProgramState,
  baseRevision: number,
  revision: number,
): PictureProgramUpdate {
  if (!Number.isSafeInteger(baseRevision) || !Number.isSafeInteger(revision) || revision <= baseRevision) {
    throw new Error("Picture Programme update revisions are invalid.");
  }
  return {
    baseRevision,
    revision,
    replace: true,
    state: {
      frameRate: next.frameRate,
      frameCount: next.frameCount,
      canvas: next.canvas,
      sources: next.sources,
    },
    document: Object.fromEntries(
      Object.entries(next.document).filter(([key]) => key !== "spans" && key !== "transfers"),
    ),
    transfers: {
      length: next.document.transfers.length,
      changes: next.document.transfers.map((value, index) => ({
        index,
        set: value,
        remove: [],
      })),
    },
    spans: {
      upsert: next.document.spans,
      remove: [],
    },
  };
}

/** Resource bindings and unchanged execution records survive author revisions within one origin. */
export class PictureProgramMaterializer {
  readonly #validated = new WeakSet<PictureProgram>();
  #sources = new WeakMap<PictureProgram["videoSources"], PictureProgramState["sources"]>();
  #addresses = new Map<string, string>();
  #records = new WeakMap<object, unknown>();
  materialize(
    program: PictureProgram,
    resolve: (resource: MediaResource, id: string) => string,
    resolveVideoSource?: (source: PictureVideoSource, baseUrl: string) => PictureProgramVideoSourceOverride | undefined,
  ): PictureProgramState {
    if (!this.#validated.has(program)) {
      const predecessor = incrementalPrograms.get(program)?.deref();
      if (predecessor === undefined || !this.#validated.has(predecessor)) assertPictureProgram(program);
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
    const replaceUrl = (value: string): string => value.replace(ARTIFACT_URI, (_value, id: string) => {
      const address = addresses.get(id);
      if (address === undefined) throw new Error(`Picture Programme Artifact ${id} is undeclared.`);
      return address;
    });
    const replaceRecord = (record: Readonly<Record<string, string>>): Readonly<Record<string, string>> => {
      const held = this.#records.get(record);
      if (held !== undefined) return held as Readonly<Record<string, string>>;
      let changed = false;
      const out: Record<string, string> = {};
      for (const [key, url] of Object.entries(record)) {
        const nextUrl = replaceUrl(url);
        if (nextUrl !== url) changed = true;
        out[key] = nextUrl;
      }
      const result = changed ? out : record;
      this.#records.set(record, result);
      return result;
    };
    /**
     * Slot-targeted artifact materialization: patches only the 4 known URL slots (`fonts[].url`,
     * `entries[].resources`, `image.url`, `shader.resources`), leaving `lutTables`, `shaders`,
     * `evaluators`, `setups`, `timeMaps`, `transfers`, `spans`, and `segments` untouched by reference.
     */
    const replaceDocument = (doc: PictureDocument): PictureDocument => {
      const cachedDoc = this.#records.get(doc);
      if (cachedDoc !== undefined) return cachedDoc as PictureDocument;

      let fontsChanged = false;
      const nextFonts = doc.fonts.map(font => {
        const nextUrl = replaceUrl(font.url);
        if (nextUrl === font.url) return font;
        fontsChanged = true;
        return { ...font, url: nextUrl };
      });
      const fonts = fontsChanged ? nextFonts : doc.fonts;

      let entriesChanged = false;
      const nextEntries = doc.entries.map(entry => {
        const nextResources = replaceRecord(entry.resources);
        if (nextResources === entry.resources) return entry;
        entriesChanged = true;
        return { ...entry, resources: nextResources };
      });
      const entries = entriesChanged ? nextEntries : doc.entries;

      let nodesChanged = false;
      const nextNodes: Record<string, PictureDocument["compositor"]["nodes"][string]> = Object.create(null);
      for (const [id, node] of Object.entries(doc.compositor.nodes)) {
        const cachedNode = this.#records.get(node);
        let materializedNode: PictureDocument["compositor"]["nodes"][string];
        if (cachedNode !== undefined) {
          materializedNode = cachedNode as PictureDocument["compositor"]["nodes"][string];
        } else {
          materializedNode = rewriteCompositorNodeArtifactUrls(node, replaceUrl);
          this.#records.set(node, materializedNode);
        }
        if (materializedNode !== node) nodesChanged = true;
        nextNodes[id] = materializedNode;
      }
      const compositor = nodesChanged ? { ...doc.compositor, nodes: nextNodes } : doc.compositor;

      const result = (fontsChanged || entriesChanged || nodesChanged)
        ? { ...doc, fonts, entries, compositor }
        : doc;
      this.#records.set(doc, result);
      return result;
    };
    let sources = resolveVideoSource === undefined ? this.#sources.get(program.videoSources) : undefined;
    if (sources === undefined) {
      sources = program.videoSources.map(source => {
        const baseUrl = addresses.get(source.artifactId);
        if (baseUrl === undefined) throw new Error(`Picture Programme Video Source ${source.id} Artifact ${source.artifactId} is undeclared.`);
        const override = resolveVideoSource?.(source, baseUrl);
        const url = override?.url === undefined ? baseUrl : encodeUrl(override.url);
        const interpretation = override?.interpretation ?? source.interpretation;
        const transport: VideoRenditionTransport = override?.transport ?? "container-stream";
        const packedAlpha = override?.packedAlpha ?? source.packedAlpha;
        return {
          id: source.id,
          url,
          transport,
          streamIndex: override?.streamIndex ?? source.streamIndex,
          presentationStart: override?.presentationStart ?? source.presentationStart,
          interpretation,
          usage: source.usage,
          sourceTime: source.sourceTime,
          ...(source.sourceFrameRate === undefined ? {} : { sourceFrameRate: source.sourceFrameRate }),
          ...(source.reconstruction === undefined ? {} : { reconstruction: source.reconstruction.kind }),
          ...(packedAlpha === undefined ? {} : { packedAlpha }),
        };
      });
      if (resolveVideoSource === undefined) this.#sources.set(program.videoSources, sources);
    }
    return {
      frameRate: program.frameRate, frameCount: program.frameCount, canvas: program.canvas,
      document: replaceDocument(program.document),
      sources,
    };
  }
}
