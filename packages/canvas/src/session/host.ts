import { randomUUID } from "node:crypto";
import type { ApplicationProductProvider } from "@hypit/application";
import { CanvasError, identity, readMediaReference, readSelection, record, text } from "../index.js";
import { ensureNodeCanvas, openNodeCanvas, type NodeCanvas } from "../node.js";
import type { MediaAssetReference } from "@hypit/media/asset";
import {
  readProjectMediaAssetEdit,
  readProjectMediaLibraryEdit,
} from "@hypit/media/asset/service";
import { projectCanvasFile, type ProjectHost } from "@hypit/project";
import { importProjectMedia, openProjectMedia } from "./media.js";
import {
  canvasStudioProduct,
  type CanvasMediaLibraryProjection,
  type CanvasPreviewRequest,
  type CanvasStudioEvent,
  type CanvasStudioObservation,
} from "./protocol.js";

export type CanvasStudioOptions = {
  readonly assertMediaUnused?: (project: ProjectHost, asset: MediaAssetReference) => Promise<void>;
};

export { canvasStudioProduct } from "./protocol.js";

export class CanvasStudioProductSession {
  readonly #lifetime = new AbortController();
  readonly #previews = new Map<string, CanvasPreviewRequest>();
  readonly #tokens = new Map<string, string>();
  readonly #project: ProjectHost;
  #tracking = 0;
  readonly canvas: NodeCanvas;

  constructor(project: ProjectHost, canvas: NodeCanvas, private readonly mediaOptions: CanvasStudioOptions = {}) {
    this.#project = project;
    this.canvas = canvas;
  }

  get closed(): AbortSignal { return this.#lifetime.signal; }

  async close(): Promise<void> {
    this.#lifetime.abort();
    this.#previews.clear();
    this.#tokens.clear();
    this.canvas.close();
  }

  retainWhenDisconnected() { return this.#tracking > 0; }

  async observe(value: unknown, locale?: string): Promise<CanvasStudioObservation> {
    const result = await this.canvas.observe(value, locale);
    if (result.kind !== "catalog") return result;
    return {
      ...result,
      mediaLibrary: await this.observeMediaLibrary(),
      derivedViews: this.#project.assets.views !== undefined,
      removeAssets: this.mediaOptions.assertMediaUnused !== undefined,
    };
  }

  async observeMediaLibrary(): Promise<CanvasMediaLibraryProjection> {
    try {
      return { state: "available", ...await this.#project.assets.observeLibrary() };
    } catch (error) {
      return { state: "invalid", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  }

  async editMediaLibrary(value: unknown): Promise<CanvasMediaLibraryProjection> {
    const edit = readProjectMediaLibraryEdit(value);
    const snapshot = await this.#project.assets.editLibrary(edit);
    return { state: "available", ...snapshot };
  }

  async editMediaAsset(value: unknown) {
    const edit = readProjectMediaAssetEdit(value);
    return await this.#project.assets.editAsset(edit, async asset => {
      if (this.mediaOptions.assertMediaUnused === undefined) {
        throw new CanvasError("unsupported", "Removing Media requires a Project reference check.");
      }
      await this.mediaOptions.assertMediaUnused(this.#project, asset);
    });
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
    const stopCanvas = this.canvas.subscribe(change => listener({ kind: "canvas", ...change }));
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

  async importMedia(request: { readonly sourcePath: string; readonly sourceName: string; readonly folder?: string }, signal: AbortSignal) {
    return await importProjectMedia(this.#project, request, AbortSignal.any([signal, this.closed]));
  }
}

export function createCanvasStudioProductProvider(options: CanvasStudioOptions = {}): ApplicationProductProvider {
  return {
    product: canvasStudioProduct,
    title: "Canvas",
    launchParameters: [{ name: "document", title: "Canvas document", required: false, initial: projectCanvasFile }],
    async open(project, value) {
      const input = value === undefined ? {} : record(value, "Canvas launch", ["document"]);
      const requested = input.document === undefined ? projectCanvasFile : text(input.document, "Canvas document path");
      const document = requested === projectCanvasFile
        ? await ensureNodeCanvas(project, projectCanvasFile, project.boundary.manifest.name)
        : requested;
      return new CanvasStudioProductSession(project, await openNodeCanvas(project, document), options);
    },
  };
}
