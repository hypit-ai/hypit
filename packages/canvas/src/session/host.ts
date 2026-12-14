import { createHash } from "node:crypto";
import type { ApplicationProductProvider } from "@hypit/application";
import type { ExecutionResourceSource } from "@hypit/execution";
import { CanvasError, identity, record, text } from "../index.js";
import { ensureNodeCanvas, openNodeCanvas, type NodeCanvas } from "../node.js";
import type { MediaAssetReference } from "@hypit/media/asset";
import {
  readProjectMediaAssetEdit,
  readProjectMediaLibraryEdit,
} from "@hypit/media/asset/service";
import { projectCanvasFile, type ProjectHost } from "@hypit/project";
import { importProjectMedia } from "./media.js";
import {
  canvasStudioProduct,
  type CanvasMediaLibraryProjection,
  type CanvasOutputQuery,
  type CanvasStudioEvent,
  type CanvasStudioObservation,
} from "./protocol.js";

export type CanvasStudioOptions = {
  readonly assertMediaUnused?: (project: ProjectHost, asset: MediaAssetReference) => Promise<void>;
};

export { canvasStudioProduct } from "./protocol.js";

export type CanvasOutputResponse =
  | {
      readonly kind: "buffered";
      readonly bytes: Uint8Array;
      readonly mediaType: string;
      readonly etag: string;
      readonly immutable: boolean;
      readonly width?: number;
      readonly height?: number;
      readonly durationSeconds?: number;
    }
  | {
      readonly kind: "stream";
      readonly source: ExecutionResourceSource;
      readonly etag: string;
      readonly immutable: boolean;
    };

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Single-owner Canvas AIGC Publication output reader served at `/api/projects/:id/canvas/output`.
 * Reuses `ProjectHost.assets.views` (`LocalMediaSourcePreviews`) for content-addressed poster caching.
 */
export async function readProjectCanvasOutput(
  project: ProjectHost,
  canvas: NodeCanvas | undefined,
  query: CanvasOutputQuery,
  signal: AbortSignal,
): Promise<CanvasOutputResponse> {
  signal.throwIfAborted();
  let ownedCanvas: NodeCanvas | undefined;
  const activeCanvas = canvas ?? (ownedCanvas = await openNodeCanvas(
    project,
    await ensureNodeCanvas(project, projectCanvasFile, project.boundary.manifest.name),
  ));
  try {
    const { publication, resource, execution } = await activeCanvas.inspectOutput(query.node, query.selection);
    signal.throwIfAborted();
    const cacheIdentity = JSON.stringify([
      "publication-output-1",
      query.selection.address.environment,
      query.selection.address.invocation,
      query.selection.output,
      query.selection.resource,
      publication.publishedAt,
      resource.mediaType,
      resource.size ?? null,
    ]);
    const immutable = true;
    const isVisual = resource.mediaType.startsWith("image/") || resource.mediaType.startsWith("video/");
    if (query.variant === "poster" && isVisual && project.assets.views?.readResourcePoster !== undefined) {
      const poster = await project.assets.views.readResourcePoster({
        cacheIdentity,
        mediaType: resource.mediaType,
        open: () => execution.openResource(query.selection.address, query.selection.output, query.selection.resource),
      }, signal);
      return {
        kind: "buffered",
        bytes: poster.bytes,
        mediaType: poster.mediaType,
        etag: poster.etag,
        immutable,
        ...(poster.width === undefined ? {} : { width: poster.width }),
        ...(poster.height === undefined ? {} : { height: poster.height }),
        ...(poster.durationSeconds === undefined ? {} : { durationSeconds: poster.durationSeconds }),
      };
    }
    const source = await execution.openResource(query.selection.address, query.selection.output, query.selection.resource);
    const etag = sha256Hex(cacheIdentity);
    return { kind: "stream", source, etag, immutable };
  } finally {
    ownedCanvas?.close();
  }
}

export class CanvasStudioProductSession {
  readonly #lifetime = new AbortController();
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

  async readOutput(query: CanvasOutputQuery, signal: AbortSignal): Promise<CanvasOutputResponse> {
    return await readProjectCanvasOutput(this.#project, this.canvas, query, AbortSignal.any([signal, this.closed]));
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
