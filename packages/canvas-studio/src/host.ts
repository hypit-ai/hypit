import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import type { ApplicationProductProvider } from "@hypit/application";
import { CanvasError, identity, readMediaReference, readSelection, record, text } from "@hypit/canvas";
import { openNodeCanvas, type NodeCanvas } from "@hypit/canvas/node";
import { isPicturePreviewRate, isWaveformPreviewResolution, type MediaSourcePreviewRequest } from "@hypit/media";
import type { MediaAssetReference } from "@hypit/media-asset";
import {
  readProjectMediaAssetEdit,
  readProjectMediaLibraryEdit,
  type ProjectMediaViewLease,
  type ProjectMediaViewObservation,
} from "@hypit/media-asset/service";
import type { ProjectHost } from "@hypit/project";
import { importProjectMedia, openProjectMedia } from "./media.js";
import {
  canvasStudioProduct,
  type CanvasMediaLibraryProjection,
  type CanvasMediaSourcePreviewResponse,
  type CanvasPreviewRequest,
  type CanvasStudioEvent,
  type CanvasStudioObservation,
} from "./protocol.js";

export type CanvasStudioOptions = {
  readonly ffprobePath?: string;
  readonly assertMediaUnused?: (project: ProjectHost, asset: MediaAssetReference) => Promise<void>;
};

export { canvasStudioProduct } from "./protocol.js";

function readExactTime(value: unknown, subject: string): { readonly ticks: string; readonly timeBase: { readonly numerator: number; readonly denominator: number } } {
  const fields = record(value, subject, ["ticks", "timeBase"]);
  if (typeof fields.ticks !== "string" || !/^-?\d+$/u.test(fields.ticks)) {
    throw new CanvasError("invalid-value", `${subject} ticks must be an integer string.`);
  }
  const timeBase = record(fields.timeBase, `${subject} timeBase`, ["numerator", "denominator"]);
  if (typeof timeBase.numerator !== "number" || !Number.isSafeInteger(timeBase.numerator) || timeBase.numerator <= 0
    || typeof timeBase.denominator !== "number" || !Number.isSafeInteger(timeBase.denominator) || timeBase.denominator <= 0) {
    throw new CanvasError("invalid-value", `${subject} timeBase must have positive integer numerator and denominator.`);
  }
  return { ticks: fields.ticks, timeBase: { numerator: timeBase.numerator, denominator: timeBase.denominator } };
}

function readSourcePreviewRequest(value: unknown): MediaSourcePreviewRequest & { readonly media: string; readonly expectedMediaGeneration: number } {
  const fields = record(value, "Media source preview", ["kind", "media", "expectedMediaGeneration", "preset", "positions", "samplesPerSecond", "blocks", "samplesPerPeak"]);
  if (fields.kind !== "media.source-preview") throw new CanvasError("invalid-value", "Source preview requires kind media.source-preview.");
  const media = text(fields.media, "Media path");
  const expectedMediaGeneration = fields.expectedMediaGeneration;
  if (typeof expectedMediaGeneration !== "number" || !Number.isSafeInteger(expectedMediaGeneration) || expectedMediaGeneration < 0) {
    throw new CanvasError("invalid-value", "Source preview requires a valid media generation.");
  }
  if (fields.preset === "filmstrip") {
    if (!Array.isArray(fields.positions) || fields.positions.length < 1 || fields.positions.length > 64) {
      throw new CanvasError("invalid-value", "Filmstrip preview requires 1 to 64 positions.");
    }
    const positions = fields.positions.map(item => readExactTime(item, "Filmstrip position"));
    const samplesPerSecond = fields.samplesPerSecond;
    if (samplesPerSecond !== undefined && !isPicturePreviewRate(samplesPerSecond)) {
      throw new CanvasError("invalid-value", "Filmstrip samplesPerSecond is invalid.");
    }
    return {
      kind: "media.source-preview",
      media,
      expectedMediaGeneration,
      preset: "filmstrip",
      positions,
      ...(samplesPerSecond === undefined ? {} : { samplesPerSecond }),
    };
  }
  if (fields.preset === "waveform") {
    const samplesPerPeak = fields.samplesPerPeak;
    if (!isWaveformPreviewResolution(samplesPerPeak) || !Array.isArray(fields.blocks)
      || fields.blocks.length < 1 || fields.blocks.length > 64
      || !fields.blocks.every(block => typeof block === "number" && Number.isSafeInteger(block) && block >= 0)) {
      throw new CanvasError("invalid-value", "Waveform preview requires a valid resolution and 1 to 64 block indices.");
    }
    return {
      kind: "media.source-preview",
      media,
      expectedMediaGeneration,
      preset: "waveform",
      samplesPerPeak,
      blocks: fields.blocks as number[],
    };
  }
  throw new CanvasError("invalid-value", "Source preview preset must be filmstrip or waveform.");
}

export class CanvasStudioProductSession {
  readonly #lifetime = new AbortController();
  readonly #previews = new Map<string, CanvasPreviewRequest>();
  readonly #tokens = new Map<string, string>();
  readonly #project: ProjectHost;
  readonly #mediaViews: ProjectMediaViewLease | undefined;
  readonly #pendingViews = new Map<string, (observation: ProjectMediaViewObservation) => void>();
  #tracking = 0;
  readonly canvas: NodeCanvas;

  constructor(project: ProjectHost, canvas: NodeCanvas, private readonly mediaOptions: CanvasStudioOptions = {}) {
    this.#project = project;
    this.canvas = canvas;
    this.#mediaViews = project.media.views?.lease(observation => {
      if (observation.state === "queued" || observation.state === "running") return;
      const resolve = this.#pendingViews.get(observation.handle);
      if (resolve !== undefined) {
        this.#pendingViews.delete(observation.handle);
        resolve(observation);
      }
    });
  }

  get closed(): AbortSignal { return this.#lifetime.signal; }

  async close(): Promise<void> {
    this.#lifetime.abort();
    this.#previews.clear();
    this.#tokens.clear();
    for (const resolve of this.#pendingViews.values()) {
      resolve({ handle: "", kind: "media.source-preview", progress: 0, state: "cancelled" });
    }
    this.#pendingViews.clear();
    this.#mediaViews?.close();
    this.canvas.close();
  }

  retainWhenDisconnected() { return this.#tracking > 0; }

  async observe(value: unknown, locale?: string): Promise<CanvasStudioObservation> {
    const result = await this.canvas.observe(value, locale);
    if (result.kind !== "catalog") return result;
    return {
      ...result,
      mediaLibrary: await this.observeMediaLibrary(),
      derivedViews: this.#mediaViews !== undefined,
      removeAssets: this.mediaOptions.assertMediaUnused !== undefined,
    };
  }

  async observeMediaLibrary(): Promise<CanvasMediaLibraryProjection> {
    try {
      return { state: "available", ...await this.#project.media.observeLibrary() };
    } catch (error) {
      return { state: "invalid", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  }

  async editMediaLibrary(value: unknown): Promise<CanvasMediaLibraryProjection> {
    const edit = readProjectMediaLibraryEdit(value);
    const snapshot = await this.#project.media.editLibrary(edit);
    return { state: "available", ...snapshot };
  }

  async editMediaAsset(value: unknown) {
    const edit = readProjectMediaAssetEdit(value);
    return await this.#project.media.editAsset(edit, async asset => {
      if (this.mediaOptions.assertMediaUnused === undefined) {
        throw new CanvasError("unsupported", "素材删除需要项目引用检查。");
      }
      await this.mediaOptions.assertMediaUnused(this.#project, asset);
    });
  }

  async sourcePreview(value: unknown, signal: AbortSignal): Promise<CanvasMediaSourcePreviewResponse> {
    if (this.#mediaViews === undefined) throw new CanvasError("unavailable", "Derived Media views are unavailable.");
    const request = readSourcePreviewRequest(value);
    const started = await this.#mediaViews.start(request);
    const settled = started.state === "queued" || started.state === "running"
      ? await new Promise<ProjectMediaViewObservation>(resolve => {
          const onAbort = () => {
            this.#pendingViews.delete(started.handle);
            this.#mediaViews?.cancel(started.handle);
            resolve({ handle: started.handle, kind: started.kind, progress: started.progress, state: "cancelled" });
          };
          const merged = AbortSignal.any([signal, this.closed]);
          if (merged.aborted) { onAbort(); return; }
          merged.addEventListener("abort", onAbort, { once: true });
          const current = this.#mediaViews?.observe(started.handle);
          if (current !== undefined && current.state !== "queued" && current.state !== "running") {
            merged.removeEventListener("abort", onAbort);
            resolve(current);
            return;
          }
          this.#pendingViews.set(started.handle, observation => {
            merged.removeEventListener("abort", onAbort);
            resolve(observation);
          });
        })
      : started;
    if (settled.state === "failed") throw new CanvasError("preview-failed", settled.diagnostic);
    if (settled.state !== "complete" || settled.result.blocks === undefined) return { blocks: [] };
    return {
      blocks: settled.result.blocks.map(({ resource, ...block }) => ({
        ...block,
        ...(resource === undefined ? {} : { resource: `api/media-views/${encodeURIComponent(resource)}` }),
      })),
    };
  }

  openMediaView(token: string) {
    const resource = this.#mediaViews?.resource(token);
    if (resource === undefined) throw new CanvasError("missing-resource", "Unknown Media view resource.");
    return {
      mediaType: resource.mediaType,
      ...(resource.size === undefined ? {} : { size: resource.size }),
      bytes: (async function* () { yield* createReadStream(resource.address); })(),
    };
  }

  async invoke(value: unknown, signal: AbortSignal) {
    const node = identity(record(value, "Canvas invocation").node, "Node ID");
    this.#tracking++;
    try {
      const receipt = await this.canvas.invoke(value, signal);
      if (receipt.admission === "accepted") {
        void this.canvas.settled(node, receipt.address).catch(() => undefined).finally(() => { this.#tracking--; });
      } else this.#tracking--;
      return receipt;
    } catch (error) {
      this.#tracking--;
      throw error;
    }
  }

  subscribe(listener: (event: CanvasStudioEvent) => void): () => void {
    const stopCanvas = this.canvas.subscribe(revision => listener({ kind: "canvas", revision }));
    const stopProject = this.#project.subscribe(event => {
      if (event.kind === "media.catalog") listener({ kind: "media" });
      if (event.kind === "media.library") listener({ kind: "media-library" });
    });
    return () => { stopCanvas(); stopProject(); };
  }

  async createPreview(value: unknown) {
    const fields = record(value, "Canvas preview");
    const request: CanvasPreviewRequest = Object.hasOwn(fields, "media")
      ? { media: readMediaReference(record(value, "Canvas Media preview", ["media"]).media) }
      : { node: identity(record(value, "Canvas preview", ["node", "selection"]).node, "Node ID"),
        ...(fields.selection === undefined ? {} : { selection: readSelection(fields.selection) }) };
    const { mediaType } = await this.resolvePreview(request);
    this.closed.throwIfAborted();
    const key = JSON.stringify(request);
    let token = this.#tokens.get(key);
    if (token === undefined) {
      token = randomUUID();
      this.#tokens.set(key, token);
      this.#previews.set(token, request);
    }
    return { token, mediaType };
  }

  openPreview(token: string) {
    const request = this.#previews.get(token);
    if (request === undefined) throw new CanvasError("missing-resource", "Unknown Canvas preview.");
    return this.resolvePreview(request);
  }

  private resolvePreview(request: CanvasPreviewRequest) {
    return "media" in request ? openProjectMedia(this.#project, request.media) : this.canvas.openPreview(request);
  }

  async importMedia(request: { sourcePath: string; sourceName: string; folder?: string | null }, signal: AbortSignal) {
    const imported = await importProjectMedia(this.#project, request, this.mediaOptions, AbortSignal.any([signal, this.closed]));
    if (request.folder) {
      try {
        const snapshot = await this.#project.media.observeLibrary();
        await this.#project.media.editLibrary({
          kind: "asset.move",
          expectedRevision: snapshot.revision,
          asset: imported.reference,
          folder: request.folder,
        });
      } catch { /* Folder may have been removed concurrently; asset remains safely at root. */ }
    }
    return imported;
  }
}

export function createCanvasStudioProductProvider(options: CanvasStudioOptions = {}): ApplicationProductProvider {
  return {
    product: canvasStudioProduct,
    title: "Canvas",
    launchParameters: [{ name: "document", title: "Canvas document", required: true, initial: "generation/opening.canvas.json" }],
    async open(project, value) {
      const input = record(value, "Canvas launch", ["document"]);
      const document = text(input.document, "Canvas document path");
      return new CanvasStudioProductSession(project, await openNodeCanvas(project, document, options), options);
    },
  };
}
