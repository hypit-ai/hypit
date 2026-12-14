import {
  filmstripSamplesPerBlock,
  isPicturePreviewRate,
  isWaveformPreviewResolution,
  type MediaSourcePreviewRequest,
  type PreviewWireBlock,
} from "../../../index.js";
import type { ProjectAssetService } from "../index.js";
import {
  ProjectMediaPreviewVersionMismatchError,
  type MediaPosterView,
  type MediaResourcePosterRequest,
  type ProjectMediaSourcePreviewQuery,
  type ProjectMediaSourcePreviewResult,
  type ProjectMediaViewExecutor,
  type ProjectMediaViews,
} from "../views.js";

/** Direct content-addressed derived Media previews owned by ProjectAssetService. */
export class NodeProjectMediaViews implements ProjectMediaViews {
  readonly #lifetime = new AbortController();
  #closed = false;

  constructor(
    private readonly media: ProjectAssetService,
    private readonly executor: ProjectMediaViewExecutor,
  ) {}

  async sourcePreview(
    query: ProjectMediaSourcePreviewQuery,
    callerSignal: AbortSignal,
  ): Promise<ProjectMediaSourcePreviewResult> {
    if (this.#closed) throw new Error("Project Media views are closed.");
    if (!Number.isSafeInteger(query.block) || query.block < 0) {
      throw new Error("Media preview block index must be a non-negative safe integer.");
    }
    const signal = AbortSignal.any([this.#lifetime.signal, callerSignal]);
    signal.throwIfAborted();

    const catalog = await this.media.observe();
    signal.throwIfAborted();
    const entry = catalog.entries.find(
      candidate => candidate.state === "available" && candidate.reference.path === query.media,
    );
    if (entry === undefined || entry.state !== "available" || entry.family === undefined) {
      throw new Error(`Project Media ${query.media} is unavailable.`);
    }

    const currentVersion = query.preset === "filmstrip" ? entry.picture?.version : entry.audioVersion;
    if (query.version !== undefined && currentVersion !== undefined && currentVersion !== query.version) {
      throw new ProjectMediaPreviewVersionMismatchError(
        `Project Media ${query.media} changed before preview sampling.`,
      );
    }

    let request: MediaSourcePreviewRequest;
    if (query.preset === "filmstrip") {
      if (!isPicturePreviewRate(query.samplesPerSecond)) {
        throw new Error("Filmstrip preview requires a supported sampling density.");
      }
      const position = {
        ticks: String(BigInt(query.block) * BigInt(filmstripSamplesPerBlock)),
        timeBase: { numerator: 1, denominator: query.samplesPerSecond },
      };
      request = {
        kind: "media.source-preview",
        preset: "filmstrip",
        positions: [position],
        samplesPerSecond: query.samplesPerSecond,
      };
    } else {
      if (!isWaveformPreviewResolution(query.samplesPerPeak)) {
        throw new Error("Waveform preview requires a valid PCM resolution.");
      }
      if (query.audioStream !== undefined && (!Number.isSafeInteger(query.audioStream) || query.audioStream < 0)) {
        throw new Error("Waveform preview audio stream index must be a non-negative integer.");
      }
      request = {
        kind: "media.source-preview",
        preset: "waveform",
        samplesPerPeak: query.samplesPerPeak,
        blocks: [query.block],
        ...(query.audioStream === undefined ? {} : { audioStream: query.audioStream }),
      };
    }

    const resolved = await this.media.resolveMedia({ path: query.media });
    signal.throwIfAborted();
    const rawBlocks = await this.executor.sourcePreview(resolved, request, signal);
    signal.throwIfAborted();

    const mediaType = query.preset === "filmstrip" ? "image/png" : "application/json";
    const blocks: PreviewWireBlock[] = rawBlocks.map(({ bytes, ...meta }) => ({
      ...meta,
      ...(bytes === undefined ? {} : { mediaType, bytes }),
    }));
    const immutable = query.version !== undefined && currentVersion === query.version;
    return { blocks, immutable };
  }

  async readPoster(media: string, callerSignal: AbortSignal): Promise<MediaPosterView> {
    if (this.#closed) throw new Error("Project Media views are closed.");
    if (this.executor.poster === undefined) throw new Error("Project Media poster views are unavailable.");
    const signal = AbortSignal.any([this.#lifetime.signal, callerSignal]);
    signal.throwIfAborted();
    const resolved = await this.media.resolveMedia({ path: media });
    signal.throwIfAborted();
    return await this.executor.poster(resolved, signal);
  }

  async readResourcePoster(request: MediaResourcePosterRequest, callerSignal: AbortSignal): Promise<MediaPosterView> {
    if (this.#closed) throw new Error("Project Media views are closed.");
    if (this.executor.resourcePoster === undefined) throw new Error("Resource poster views are unavailable.");
    const signal = AbortSignal.any([this.#lifetime.signal, callerSignal]);
    signal.throwIfAborted();
    return await this.executor.resourcePoster(request, signal);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifetime.abort();
    await this.executor.close();
  }
}
