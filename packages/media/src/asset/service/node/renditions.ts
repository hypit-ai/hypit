import {
  classifyVideoContainerTransport,
  isRemuxableVideoContainer,
  pictureRequiresHostDecode,
  type ResolvedVideoRendition,
} from "../../../index.js";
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
    const alphaMode = interpretation.picture.alphaMode;
    const hostDecode = pictureRequiresHostDecode(interpretation.picture);

    if (
      this.remux !== undefined
      && !hostDecode
      && isRemuxableVideoContainer(resource.address, resource.mediaType)
    ) {
      const remuxed = await this.remux.remux({
        source: resource,
        streamIndex,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      request.signal?.throwIfAborted();
      if (remuxed !== undefined) {
        return {
          transport: "container-stream",
          origin: "remux",
          resource: remuxed,
          streamIndex: 0,
          presentationStart,
          interpretation,
        };
      }
    }

    const transport = classifyVideoContainerTransport({
      mediaType: resource.mediaType,
      address: resource.address,
      alphaMode,
      bitDepth: interpretation.picture.bitDepth,
      colorTransfer: interpretation.picture.colorTransfer,
    });
    if (transport === "container-stream") {
      return {
        transport,
        origin: "source",
        resource,
        streamIndex,
        presentationStart,
        interpretation,
      };
    }
    return {
      transport,
      origin: "source",
      resource,
      streamIndex,
      presentationStart,
      interpretation,
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
  }
}
