import type {
  Capability, ImageGenerationRequest, ModelReference, MusicGenerationRequest, VideoGenerationRequest, VideoMattingRequest,
} from "@hypit/execution/model";
import type { QuoteInputs } from "@hypit/execution";
import type { ProviderEndpoint } from "@hypit/execution/provider";
import { bindHypiHubJob } from "./jobs.js";
import type { HypiHubCard, ResolvedOffering } from "./catalog.js";
import { imageSelection, videoImageCount, videoSelection } from "./visual.js";
import type { HypiHubInputs } from "./client.js";
import type { HypiHubUsage } from "./pricing.js";
import type { HypiHubProviderContext } from "./provider.js";

function defined(fields: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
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

function mattingMime(format: string | undefined): string {
  return format === "MOV" ? "video/quicktime" : `video/${(format ?? "webm").toLowerCase()}`;
}

function musicMime(format: string | undefined): string {
  switch (format?.toLowerCase()) {
    case "wav": return "audio/wav";
    case "flac": return "audio/flac";
    case "opus":
    case "ogg": return "audio/ogg";
    case "aac": return "audio/aac";
    default: return "audio/mpeg";
  }
}

async function musicBody(request: MusicGenerationRequest, input: HypiHubInputs): Promise<object> {
  const referenceAudio = await urls(input, request.referenceAudios);
  return defined({
    prompt: request.prompt,
    lyrics: request.lyrics,
    instrumental: request.instrumental,
    duration_seconds: request.duration !== undefined && request.duration > 0 ? request.duration : undefined,
    n: request.n,
    title: request.title,
    language: request.language,
    response_format: request.format,
    seed: request.seed,
    reference_audio: referenceAudio,
  });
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
    selectors: defined({ response_format: request.format, instrumental: request.instrumental }),
    requests: trackCount,
    ...(audioSeconds === undefined ? {} : { audioSeconds }),
    depends: ["duration", "n"],
  };
}

/** HypiHub job Endpoints for each Catalog model whose protocol HypiHub's job API translates. */
export function hypiHubJobs(provider: HypiHubProviderContext, capabilities: readonly Capability[]): ProviderEndpoint[] {
  return capabilities.flatMap((capability): ProviderEndpoint[] => {
    switch (capability.protocol.id) {
      case "video-generation.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<VideoGenerationRequest>, output: "video",
        mode: request => request.mode,
        select: videoSelection,
        body: videoBody,
        mime: request => request.outputFormat?.toLowerCase() === "mov" ? "video/quicktime" : "video/mp4",
        usage: videoUsage,
      })];
      case "image-generation.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<ImageGenerationRequest>, output: "image",
        mode: request => request.mode,
        select: imageSelection,
        body: imageBody,
        usage: imageUsage,
        mime: request => request.outputFormat === "jpeg" || request.outputFormat === "jpg" ? "image/jpeg" : `image/${request.outputFormat ?? "png"}`,
      })];
      case "music-generation.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<MusicGenerationRequest>, output: "audio",
        tool: { format: "response_format" },
        mode: request => request.mode,
        select: () => ({ endpoint: "audio_music" }),
        body: (request, input) => musicBody(request, input),
        mime: request => musicMime(request.format),
        usage: musicUsage,
      })];
      case "video-matting.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<VideoMattingRequest>, output: "video",
        tool: { format: "format", backgroundColor: "background_color" },
        select: () => ({ endpoint: "videos" }),
        usage: (request, inputs) => ({
          selectors: {}, sourceSeconds: inputs[request.source.resource]?.durationSeconds, depends: ["source"],
        }),
        body: async (request, input) => ({
          ref_video_url: await input.url(request.source), format: request.format, background_color: request.backgroundColor,
        }),
        mime: request => mattingMime(request.format),
      })];
      default: return [];
    }
  });
}
