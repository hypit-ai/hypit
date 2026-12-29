import {
  depthMetrics,
  depthNormalizations,
  depthPixelEncodings,
  type AudioSeparateRequest,
  type Capability,
  type DepthMetric,
  type DepthNormalization,
  type DepthPixelEncoding,
  type ImageGenerationRequest,
  type ModelReference,
  type MusicGenerationRequest,
  type SoundEffectRequest,
  type VideoDepthEncodingMetadata,
  type VideoDepthRequest,
  type VideoEnhanceRequest,
  type VideoGenerationRequest,
  type VideoMattingRequest,
} from "@hypit/execution/model";
import type { QuoteInputMetadata, QuoteInputs } from "@hypit/execution";
import type { CapabilityHandler, JobCapabilityHandler } from "@hypit/execution/backend";
import { bindHypiHubJob } from "./jobs.js";
import { endpointPath, requireOffering, verifyOffering, type HypiHubCard, type ResolvedOffering } from "./catalog.js";
import { imageSelection, videoImageCount, videoSelection } from "./visual.js";
import { failed, type HypiHubInputs } from "./client.js";
import { hypiHubJobFailure } from "./errors.js";
import { quoteHypiHub, type HypiHubSourceVideo, type HypiHubUsage } from "./pricing.js";
import { hypiHubQuoteFailure, type HypiHubContext } from "./context.js";
import {
  checkJobDeadline, collectHypiHubJobAssets, dispatchHypiHubRequest, handleHypiHubJobPollError,
  interpretHypiHubJobPoll, isJobComplete, jobPath, prepareHypiHubSubmission, receiveDirectAudio,
  type OrderedJobAsset,
} from "./dispatch.js";
import { mimeForFormat } from "./media.js";
import { legacyDepthEncodings } from "./legacy-routes.js";
import { serializeWireFields, toolVariant, type WireFieldSpec } from "./support.js";

function defined(fields: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function sourceVideoOf(input: QuoteInputMetadata | undefined): HypiHubSourceVideo | undefined {
  if (input === undefined) return undefined;
  const result: HypiHubSourceVideo = {
    ...(input.durationSeconds === undefined ? {} : { durationSeconds: input.durationSeconds }),
    ...(input.width === undefined ? {} : { width: input.width }),
    ...(input.height === undefined ? {} : { height: input.height }),
    ...(input.frameRate === undefined ? {} : { frameRate: input.frameRate }),
  };
  return Object.keys(result).length === 0 ? undefined : result;
}

function videoOperationOf(mode: VideoGenerationRequest["mode"]): string {
  switch (mode) {
    case "edit": return "edit";
    case "extend": return "extend";
    default: return "generate";
  }
}

function videoUsage(request: VideoGenerationRequest, inputs: QuoteInputs): HypiHubUsage {
  return {
    selectors: defined({ resolution: request.resolution, aspect_ratio: request.aspectRatio, generate_audio: request.generateAudio,
      output_format: request.outputFormat, seconds: request.duration, duration: request.duration }),
    videoOperation: videoOperationOf(request.mode),
    inputImages: videoImageCount(request),
    ...(request.duration === undefined ? {} : { seconds: request.duration }),
    referenceVideos: (request.referenceVideos ?? []).map(reference => inputs[reference.resource]?.durationSeconds),
    depends: ["duration", "resolution", "generateAudio", "firstFrame", "lastFrame", "referenceImages", "referenceVideos"],
  };
}

function imageUsage(request: ImageGenerationRequest): HypiHubUsage {
  return {
    selectors: defined({ resolution: request.resolution, quality: request.quality, aspect_ratio: request.aspectRatio,
      output_format: request.outputFormat, background: request.background }),
    images: request.n ?? 1, inputImages: (request.images?.length ?? 0) + Number(!!request.mask),
    depends: ["n", "resolution", "quality", "images", "mask"],
  };
}

async function urls(input: HypiHubInputs, refs: readonly ModelReference[] | undefined, reviewVisual?: true): Promise<string[] | undefined> {
  if (refs === undefined) return undefined;
  const result: string[] = [];
  for (const ref of refs) result.push(await input.url(ref, reviewVisual));
  return result;
}

async function videoBody(request: VideoGenerationRequest, input: HypiHubInputs, card: HypiHubCard,
  offering: ResolvedOffering): Promise<object> {
  const person = card.uploads?.person_reference === true ? true : undefined;
  const first = request.firstFrame === undefined ? undefined : await input.url(request.firstFrame, person);
  const taskType = request.mode === "edit" ? "edit" : request.mode === "extend" ? "extend" : undefined;
  return {
    prompt: request.prompt,
    task_type: taskType,
    seconds: request.mode === "edit" ? undefined : request.duration,
    resolution: request.resolution,
    aspect_ratio: request.aspectRatio,
    output_format: request.outputFormat,
    generate_audio: request.generateAudio,
    watermark: request.watermark,
    web_search: request.webSearch,
    seed: request.seed,
    first_frame: offering.frameAsReference ? undefined : first,
    last_frame: request.lastFrame === undefined ? undefined : await input.url(request.lastFrame, person),
    reference_image_urls: offering.frameAsReference ? [first] : await urls(input, request.referenceImages, person),
    reference_videos: await urls(input, request.referenceVideos, person),
    reference_audios: await urls(input, request.referenceAudios),
  };
}

async function imageBody(request: ImageGenerationRequest, input: HypiHubInputs): Promise<object> {
  const references = await urls(input, request.images);
  return {
    prompt: request.prompt, aspect_ratio: request.aspectRatio, resolution: request.resolution, quality: request.quality,
    background: request.background, output_format: request.outputFormat, watermark: request.watermark, nsfw_check: request.nsfwCheck,
    n: request.n, reference_images: references?.map(url => ({ url })),
    mask: request.mask === undefined ? undefined : { url: await input.url(request.mask) },
  };
}

const musicWireFields: readonly WireFieldSpec<MusicGenerationRequest>[] = [
  { field: "prompt", wire: "prompt" },
  { field: "lyrics", wire: "lyrics" },
  { field: "instrumental", wire: "instrumental" },
  { field: "duration", wire: "duration_seconds", serialize: value => typeof value === "number" && value > 0 ? value : undefined },
  { field: "n", wire: "n" },
  { field: "title", wire: "title" },
  { field: "language", wire: "language" },
  { field: "outputFormat", wire: "response_format" },
  { field: "seed", wire: "seed" },
];

const soundEffectWireFields: readonly WireFieldSpec<SoundEffectRequest>[] = [
  { field: "prompt", wire: "input", restrict: false },
  { field: "prompt", wire: "prompt", restrict: false },
  { field: "duration", wire: "duration_seconds" },
  { field: "loop", wire: "loop" },
  { field: "promptInfluence", wire: "prompt_influence" },
  { field: "outputFormat", wire: "response_format" },
  { field: "seed", wire: "seed" },
];

const videoMattingWireFields: readonly WireFieldSpec<VideoMattingRequest>[] = [
  { field: "outputFormat", wire: "format" },
  { field: "backgroundColor", wire: "background_color" },
];

const videoEnhanceWireFields: readonly WireFieldSpec<VideoEnhanceRequest>[] = [
  { field: "scale", wire: "scale" },
  { field: "resolution", wire: "resolution" },
  { field: "fps", wire: "fps" },
  { field: "fpsMultiplier", wire: "fps_multiplier" },
  { field: "quality", wire: "tool_version" },
  { field: "outputFormat", wire: "output_format" },
  { field: "scene", wire: "scene" },
  { field: "style", wire: "enhance_style" },
  { field: "bitrateLevel", wire: "bitrate_level" },
  { field: "alignSourceSpec", wire: "align_source_spec" },
];

const audioSeparateWireFields: readonly WireFieldSpec<AudioSeparateRequest>[] = [
  { field: "scene", wire: "scene" },
  { field: "outputFormat", wire: "output_format" },
];

const videoDepthWireFields: readonly WireFieldSpec<VideoDepthRequest>[] = [
  { field: "quality", wire: "encoder" },
];

function enhanceUsage(request: VideoEnhanceRequest, inputs: QuoteInputs): HypiHubUsage {
  const sourceVideo = sourceVideoOf(inputs[request.source.resource]);
  return {
    selectors: defined({
      resolution: request.resolution,
      scale: request.scale,
      fps: request.fps,
      fps_multiplier: request.fpsMultiplier,
      quality: request.quality,
      tool_version: request.quality,
      output_format: request.outputFormat,
    }),
    preservesSourceDuration: true,
    ...(sourceVideo === undefined ? {} : { sourceVideo }),
    depends: ["source", "resolution", "scale", "fps", "fpsMultiplier", "quality"],
  };
}

function normalizeStemIdentity(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const stem = raw.trim().replace(/\.[A-Za-z0-9]{1,8}$/u, "").toLowerCase();
  const cleaned = stem.replace(/[^a-z0-9.-]+/gu, "-").replace(/^[^a-z]+|[-.]+$/gu, "").slice(0, 192);
  if (!/^[a-z][a-z0-9.-]{0,191}$/u.test(cleaned)) return undefined;
  if (/^(?:audio|output|file|item)(?:-\d+)?$/u.test(cleaned)) return undefined;
  return cleaned;
}

function serverStemName(asset: Readonly<Record<string, unknown>>): string | undefined {
  const metadata = asset.metadata !== null && typeof asset.metadata === "object" && !Array.isArray(asset.metadata)
    ? asset.metadata as Readonly<Record<string, unknown>>
    : undefined;
  for (const candidate of [
    asset.stem,
    asset.role,
    metadata?.stem,
    metadata?.role,
    asset.label,
    asset.name,
    metadata?.label,
    metadata?.name,
  ]) {
    const normalized = normalizeStemIdentity(candidate);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

function separationStemNames(scene: string | undefined, assets: readonly OrderedJobAsset[]): readonly string[] {
  const fromServer = assets.map(({ asset }) => serverStemName(asset));
  if (fromServer.every((name): name is string => name !== undefined) && new Set(fromServer).size === fromServer.length) {
    return fromServer;
  }
  const count = assets.length;
  const normalizedScene = scene?.trim().toLowerCase();
  if ((normalizedScene === "drama" || normalizedScene === "narrate" || normalizedScene === "game") && count === 3) {
    return ["voice", "music", "effects"];
  }
  if ((normalizedScene === undefined || normalizedScene === "audio" || normalizedScene === "music") && count === 2) {
    return ["voice", "background"];
  }
  if (count === 3) return ["voice", "music", "effects"];
  if (count === 2) return ["voice", "background"];
  return Array.from({ length: count }, (_, index) => `stem-${index + 1}`);
}

function plainRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function parseDepthMetadata(raw: unknown): VideoDepthEncodingMetadata | undefined {
  const obj = plainRecord(raw);
  if (obj === undefined) return undefined;
  const rawEncoding = obj.pixelEncoding ?? obj.pixel_encoding;
  const rawMetric = obj.metric;
  const rawNorm = obj.normalization;
  const pixelEncoding = typeof rawEncoding === "string" && (depthPixelEncodings as readonly string[]).includes(rawEncoding)
    ? rawEncoding as DepthPixelEncoding : undefined;
  const metric = typeof rawMetric === "string" && (depthMetrics as readonly string[]).includes(rawMetric)
    ? rawMetric as DepthMetric : undefined;
  const normalization = typeof rawNorm === "string" && (depthNormalizations as readonly string[]).includes(rawNorm)
    ? rawNorm as DepthNormalization : undefined;
  if (pixelEncoding === undefined && metric === undefined && normalization === undefined) return undefined;
  const resolvedEncoding = pixelEncoding ?? "unknown";
  const resolvedMetric = metric ?? "unknown";
  const resolvedNormalization = normalization ?? "unknown";
  const rawColormap = obj.colormap;
  const colormap = resolvedEncoding === "colormap" && typeof rawColormap === "string" && rawColormap.trim() !== ""
    ? rawColormap.trim() : undefined;
  const rawRange = obj.rangeMeters ?? obj.range_meters;
  const rangeMeters = resolvedNormalization === "metric"
    && Array.isArray(rawRange) && rawRange.length === 2
    && typeof rawRange[0] === "number" && Number.isFinite(rawRange[0])
    && typeof rawRange[1] === "number" && Number.isFinite(rawRange[1])
    && rawRange[0] >= 0 && rawRange[0] < rawRange[1]
    ? [rawRange[0], rawRange[1]] as const
    : undefined;
  return {
    pixelEncoding: resolvedEncoding,
    metric: resolvedMetric,
    normalization: resolvedNormalization,
    ...(colormap === undefined ? {} : { colormap }),
    ...(rangeMeters === undefined ? {} : { rangeMeters }),
  };
}

async function resolveDepthEncoding(
  hub: HypiHubContext,
  capabilityId: string,
  assets: readonly OrderedJobAsset[],
  signal: AbortSignal,
): Promise<VideoDepthEncodingMetadata> {
  for (const { asset } of assets) {
    const metadata = plainRecord(asset.metadata);
    const parsed = parseDepthMetadata(asset.depth)
      ?? parseDepthMetadata(metadata?.depth)
      ?? parseDepthMetadata(asset.output_encoding)
      ?? parseDepthMetadata(metadata?.output_encoding);
    if (parsed !== undefined) return parsed;
  }
  const card = await hub.models.card(capabilityId, signal).catch(() => undefined);
  if (card !== undefined) {
    const variant = toolVariant(card);
    const parsed = parseDepthMetadata(card.specification?.depth_encoding)
      ?? parseDepthMetadata(variant?.depth_encoding)
      ?? parseDepthMetadata(variant?.output_encoding);
    if (parsed !== undefined) return parsed;
  }
  const fallback = legacyDepthEncodings[capabilityId];
  if (fallback !== undefined) return fallback;
  return { pixelEncoding: "unknown", metric: "unknown", normalization: "unknown" };
}

function musicUsage(request: MusicGenerationRequest, inputs: QuoteInputs): HypiHubUsage {
  const sourceAudioDuration = (request.referenceAudios ?? [])
    .map(ref => inputs[ref.resource]?.durationSeconds)
    .find(value => typeof value === "number" && value > 0);
  const trackCount = request.n ?? 1;
  const requestedDuration = request.duration !== undefined && request.duration > 0 ? request.duration : undefined;
  const audioSeconds = requestedDuration !== undefined
    ? requestedDuration * trackCount
    : sourceAudioDuration !== undefined
      ? sourceAudioDuration * trackCount
      : undefined;
  return {
    selectors: defined({ response_format: request.outputFormat, instrumental: request.instrumental }),
    requests: trackCount,
    ...(audioSeconds === undefined ? {} : { audioSeconds }),
    depends: ["duration", "n"],
  };
}

function soundEffectBody(request: SoundEffectRequest, card: HypiHubCard): Record<string, unknown> {
  return serializeWireFields(request, card, soundEffectWireFields);
}

function soundEffectUsesAsyncJob(card: HypiHubCard): boolean {
  if (card.specification?.endpoint === "/v1/audio/music") return true;
  return !card.endpoints.has("audio_speech") && card.endpoints.has("audio_music");
}

function bindSoundEffect(hub: HypiHubContext, capability: Capability<SoundEffectRequest>): JobCapabilityHandler<SoundEffectRequest> {
  const { client, models } = hub;
  const usage = (request: SoundEffectRequest): HypiHubUsage => ({
    selectors: request.outputFormat === undefined ? {} : { response_format: request.outputFormat },
    text: request.prompt,
    ...(request.duration === undefined ? {} : { audioSeconds: request.duration }),
    depends: ["duration", "prompt"],
  });
  const fallbackMime = (request: SoundEffectRequest) => mimeForFormat("audio", request.outputFormat, "mp3");
  const selectionFor = (request: SoundEffectRequest, card: HypiHubCard) => ({
    endpoint: soundEffectUsesAsyncJob(card) ? "audio_music" as const : "audio_speech" as const,
    toolParams: soundEffectBody(request, card),
  });
  return {
    kind: "job", capability,
    support: signal => hub.support(capability, {
      endpoint: "audio_speech",
      fallbackEndpoints: ["audio_music"],
      wireFields: soundEffectWireFields as readonly WireFieldSpec[],
    }, signal),
    reference: (request, _inputs, signal) => models.reference(
      capability.id,
      undefined,
      usage(request),
      card => selectionFor(request, card),
      signal,
    ),
    async quote(request, _inputs, signal) {
      try {
        const card = await models.require(capability.id, undefined, ["audio_speech", "audio_music"], signal);
        const offering = requireOffering(card, selectionFor(request, card));
        return quoteHypiHub(offering, usage(request));
      } catch (error) {
        signal.throwIfAborted();
        return hypiHubQuoteFailure(error);
      }
    },
    async submit(context) {
      const prepared = await prepareHypiHubSubmission(client, capability.id, context.invocation, context.signal, async () => {
        const card = await models.require(capability.id, undefined, ["audio_speech", "audio_music"], context.signal);
        const asyncJob = soundEffectUsesAsyncJob(card);
        const body = soundEffectBody(context.request, card);
        const selection = { endpoint: asyncJob ? "audio_music" as const : "audio_speech" as const, toolParams: body };
        const offering = requireOffering(card, selection);
        await verifyOffering(models, card.id, selection, context.signal, offering);
        return { card, asyncJob, body };
      });
      if (!prepared.ok) return prepared.result;
      const { card, asyncJob, body } = prepared.value;

      if (!asyncJob) {
        const sent = await dispatchHypiHubRequest(client, capability.id, context.invocation, () =>
          client.response("/audio/speech", context.signal, client.post({ model: card.id, ...body }, context.invocation)),
        );
        if (!sent.ok) return sent.result;
        return await receiveDirectAudio(client, sent.value, fallbackMime(context.request), context, context.signal);
      }

      const sent = await dispatchHypiHubRequest(client, capability.id, context.invocation, () =>
        client.json(endpointPath("audio_music"), context.signal, client.post({ model: card.id, ...body }, context.invocation)),
      );
      if (!sent.ok) return sent.result;

      const job = sent.value;
      const task = job.id ?? job.job_id;
      if (typeof task !== "string" || task.trim() === "") throw new Error("Hypit audio submission has no job receipt.");
      const receipt = { id: task, resume: { startedAt: Date.now() } };
      const rejected = hypiHubJobFailure(job, receipt.id);
      if (rejected !== undefined) return { ...failed(rejected, "hypihub-job-failed"), receipt };
      return isJobComplete(job.status) ? { status: "ready", receipt } : { ...client.pending(undefined, "submitted"), receipt };
    },
    async poll({ receipt, signal }) {
      const expired = checkJobDeadline(
        client,
        receipt,
        "audio job receipt",
        "hypihub-job-timeout",
        "Hypit sound effect job exceeded its deadline. Check its receipt for the remote outcome.",
      );
      if (expired !== undefined) return expired;
      try {
        const job = await client.json(jobPath(receipt.id), signal);
        return interpretHypiHubJobPoll(client, job, receipt.id);
      } catch (error) {
        return handleHypiHubJobPollError(client, error, signal, "retrying sound effect job", [404, 408, 429]);
      }
    },
    async collect({ receipt, request, signal, writeResource }) {
      const expired = checkJobDeadline(
        client,
        receipt,
        "audio job receipt",
        "hypihub-job-timeout",
        "Hypit sound effect job exceeded its deadline. Check its receipt for the remote outcome.",
      );
      if (expired !== undefined) return expired;
      return await collectHypiHubJobAssets({
        client,
        jobId: receipt.id,
        output: "audio",
        fallbackMime: fallbackMime(request),
        writer: { writeResource },
        signal,
      });
    },
  };
}

/** HypiHub job handlers for each Catalog model whose protocol HypiHub's job API translates. */
export function hypiHubJobs(hub: HypiHubContext, capabilities: readonly Capability[]): CapabilityHandler[] {
  return capabilities.flatMap((capability): CapabilityHandler[] => {
    switch (capability.protocol.id) {
      case "sound-effect.v1": return [bindSoundEffect(hub, capability as Capability<SoundEffectRequest>)];
      case "video-generation.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<VideoGenerationRequest>, output: "video",
        mode: request => request.mode,
        select: videoSelection,
        body: videoBody,
        mime: request => mimeForFormat("video", request.outputFormat, "mp4"),
        usage: videoUsage,
      })];
      case "image-generation.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<ImageGenerationRequest>, output: "image",
        mode: request => request.mode,
        select: imageSelection,
        body: imageBody,
        usage: imageUsage,
        mime: request => mimeForFormat("image", request.outputFormat, "png"),
      })];
      case "music-generation.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<MusicGenerationRequest>, output: "audio",
        wireFields: musicWireFields,
        mode: request => request.mode,
        select: () => ({ endpoint: "audio_music" }),
        body: async (request, input, card) => defined({
          ...serializeWireFields(request, card, musicWireFields),
          reference_audio: await urls(input, request.referenceAudios),
        }),
        mime: request => mimeForFormat("audio", request.outputFormat, "mp3"),
        usage: musicUsage,
      })];
      case "video-matting.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<VideoMattingRequest>, output: "video",
        wireFields: videoMattingWireFields,
        select: () => ({ endpoint: "videos" }),
        usage: (request, inputs) => {
          const sourceVideo = sourceVideoOf(inputs[request.source.resource]);
          return {
            selectors: {},
            preservesSourceDuration: true,
            ...(sourceVideo === undefined ? {} : { sourceVideo }),
            depends: ["source"],
          };
        },
        body: async (request, input, card) => ({
          ref_video_url: await input.url(request.source),
          ...serializeWireFields(request, card, videoMattingWireFields),
        }),
        mime: request => mimeForFormat("video", request.outputFormat, "webm"),
      })];
      case "video-enhance.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<VideoEnhanceRequest>, output: "video",
        wireFields: videoEnhanceWireFields,
        select: () => ({ endpoint: "videos" }),
        usage: enhanceUsage,
        body: async (request, input, card) => ({
          video_url: await input.url(request.source),
          ...serializeWireFields(request, card, videoEnhanceWireFields),
        }),
        mime: request => mimeForFormat("video", request.outputFormat, "mp4"),
      })];
      case "audio-separate.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<AudioSeparateRequest>, output: "audio",
        wireFields: audioSeparateWireFields,
        select: () => ({ endpoint: "audio_music" }),
        usage: (request, inputs) => {
          const duration = inputs[request.source.resource]?.durationSeconds;
          return {
            selectors: {},
            ...(duration === undefined ? {} : { audioSeconds: duration }),
            depends: ["source"],
            notes: ["Charge covers all output stems once based on input audio duration."],
          };
        },
        body: async (request, input, card) => ({
          audio_url: await input.url(request.source),
          ...serializeWireFields(request, card, audioSeparateWireFields),
        }),
        mime: request => mimeForFormat("audio", request.outputFormat, "aac"),
        assetNames: (request, assets) => separationStemNames(request.scene, assets),
      })];
      case "video-depth.v1": return [bindHypiHubJob(hub, {
        capability: capability as Capability<VideoDepthRequest>, output: "video",
        wireFields: videoDepthWireFields,
        select: () => ({ endpoint: "videos" }),
        usage: () => ({
          selectors: {},
          missing: ["compute time"],
          depends: ["compute time"],
          notes: ["Billed by remote compute time, independent of clip duration; final charge follows measured runtime."],
        }),
        body: async (request, input, card) => ({
          video_url: await input.url(request.source),
          ...serializeWireFields(request, card, videoDepthWireFields),
        }),
        mime: () => mimeForFormat("video", "mp4"),
        resultValue: async (names, _request, assets, signal) => ({
          videos: [...names],
          depth: await resolveDepthEncoding(hub, capability.id, assets, signal),
        }),
      })];
      default: return [];
    }
  });
}
