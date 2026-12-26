import type { ResolvedVideoRendition } from "../../../index.js";
import type { ProjectMediaProxies } from "../proxies.js";
import type {
  ProjectMediaRemuxExecutor,
  ProjectMediaRenditions,
  ResolveProjectVideoRenditionRequest,
  ResolveVideoResourceRenditionRequest,
} from "../renditions.js";
import type { ProjectAssetService } from "../service.js";

/** Node implementation of unified playable video rendition resolution for one ProjectAssetService. */
export class NodeProjectMediaRenditions implements ProjectMediaRenditions {
  #closed = false;

  constructor(
    private readonly service: ProjectAssetService,
    private readonly proxies?: ProjectMediaProxies,
    private readonly remux?: ProjectMediaRemuxExecutor,
  ) {}

  #assertOpen(): void {
    if (this.#closed) throw new Error("Project Media renditions are closed.");
  }

  async resolveVideo(request: ResolveProjectVideoRenditionRequest): Promise<ResolvedVideoRendition> {
    this.#assertOpen();
    request.signal?.throwIfAborted();
    const source = await this.service.resolveMedia(request.reference, request.files);
    request.signal?.throwIfAborted();
    const picture = source.interpretation.picture;
    if (picture === undefined || picture.kind !== "signal") {
      throw new Error(`Project Media Asset ${request.reference.path} has no moving picture.`);
    }

    if (request.intent === "interactive" && this.proxies !== undefined && request.profile !== undefined) {
      const proxy = await this.proxies.resolve(request.reference, request.profile, request.files);
      request.signal?.throwIfAborted();
      if (proxy.state === "proxy" && proxy.media.interpretation.picture?.kind === "signal") {
        const pic = proxy.media.interpretation.picture;
        return {
          transport: "container-stream",
          origin: "proxy",
          resource: proxy.media.resource,
          streamIndex: pic.streamIndex,
          presentationStart: pic.presentationStart,
          interpretation: pic.interpretation,
        };
      }
    }

    return await this.resolveVideoResource({
      resource: source.resource,
      streamIndex: picture.streamIndex,
      presentationStart: picture.presentationStart,
      interpretation: picture.interpretation,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  }

  async resolveVideoResource(request: ResolveVideoResourceRenditionRequest): Promise<ResolvedVideoRendition> {
    this.#assertOpen();
    request.signal?.throwIfAborted();
    const { resource, streamIndex, presentationStart, interpretation } = request;

    if (this.remux !== undefined) {
      const prepared = await this.remux.remux({
        source: resource,
        streamIndex,
        interpretation,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      request.signal?.throwIfAborted();
      if (prepared !== undefined) {
        return {
          transport: "container-stream",
          origin: prepared.origin,
          resource: prepared.resource,
          streamIndex: 0,
          presentationStart: prepared.presentationStart ?? presentationStart,
          interpretation: prepared.interpretation ?? interpretation,
          ...(prepared.packedAlpha === undefined ? {} : { packedAlpha: prepared.packedAlpha }),
        };
      }
    }

    return {
      transport: "container-stream",
      origin: "source",
      resource,
      streamIndex,
      presentationStart,
      interpretation,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.remux?.close();
  }
}
