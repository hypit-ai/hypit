import type {
  Capability, ImageGenerationRequest, ModelReference, VideoGenerationRequest, VideoMattingRequest,
} from "@hypit/execution/model";
import type { QuoteInputs } from "@hypit/execution";
import type { ProviderEndpoint } from "@hypit/execution/provider";
import { bindHypiHubJob } from "./jobs.js";
import type { HypiHubCard, Selection } from "./catalog.js";
import type { HypiHubInputs } from "./client.js";
import type { HypiHubUsage } from "./pricing.js";
import type { HypiHubProviderContext } from "./provider.js";

function defined(fields: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

function videoUsage(request: VideoGenerationRequest, inputs: QuoteInputs): HypiHubUsage {
  return {
    selectors: defined({ resolution: request.resolution, aspect_ratio: request.aspectRatio, generate_audio: request.generateAudio,
      seconds: request.duration, duration: request.duration }),
    ...(request.duration === undefined ? {} : { seconds: request.duration }),
    referenceVideos: (request.referenceVideos ?? []).map(reference => inputs[reference.resource]?.durationSeconds),
    depends: ["duration", "resolution", "generateAudio", "referenceVideos"],
  };
}

function imageUsage(request: ImageGenerationRequest): HypiHubUsage {
  return {
    selectors: defined({ resolution: request.resolution, quality: request.quality, aspect_ratio: request.aspectRatio,
      output_format: request.outputFormat, background: request.background }),
    images: request.n ?? 1, inputImages: request.images?.length ?? 0,
    depends: ["n", "resolution", "quality", "images"],
  };
}

async function urls(input: HypiHubInputs, refs: readonly ModelReference[] | undefined, reviewVisual?: true): Promise<string[] | undefined> {
  if (refs === undefined) return undefined;
  const result: string[] = [];
  for (const ref of refs) result.push(await input.url(ref, reviewVisual));
  return result;
}

function videoSelection(model: string, request: VideoGenerationRequest): Selection {
  const video = request.referenceVideos?.length ?? 0;
  const audio = request.referenceAudios?.length ?? 0;
  const images = request.referenceImages?.length ?? (request.lastFrame ? 2 : request.firstFrame ? 1 : 0);
  return { model, operation: "videos", variant: {
    operation: request.mode === "text" ? "text-to-video" : request.mode === "frames" ? "image-to-video" : "reference-to-video",
    roles: request.mode === "text" ? ["none"] : request.mode === "frames"
      ? [images === 2 ? "first_last_images" : "first_image"]
      : video || audio ? ["multimodal"] : ["multimodal", "reference_image"],
    images, videos: video, audios: audio,
    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
    ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
    ...(request.duration === undefined ? {} : { duration: request.duration }),
    ...(request.generateAudio === undefined ? {} : { generateAudio: request.generateAudio }),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
  } };
}

/**
 * Mark visual references as possible person references when the model card declares `uploads.person_reference: true`,
 * falling back to the Seedance family prefix until every card publishes the upload policy.
 */
function personReferences(card: HypiHubCard): true | undefined {
  if (card.uploads?.person_reference === true) return true;
  return [...card.names].some(name => name.startsWith("bytedance/seedance-")) ? true : undefined;
}

async function videoBody(request: VideoGenerationRequest, input: HypiHubInputs, card: HypiHubCard): Promise<object> {
  const person = personReferences(card);
  return {
    prompt: request.prompt, seconds: request.duration, resolution: request.resolution, aspect_ratio: request.aspectRatio,
    generate_audio: request.generateAudio, web_search: request.webSearch, seed: request.seed,
    first_frame: request.firstFrame === undefined ? undefined : await input.url(request.firstFrame, person),
    last_frame: request.lastFrame === undefined ? undefined : await input.url(request.lastFrame, person),
    reference_image_urls: await urls(input, request.referenceImages, person),
    reference_videos: await urls(input, request.referenceVideos, person),
    reference_audios: await urls(input, request.referenceAudios),
  };
}

function imageSelection(model: string, request: ImageGenerationRequest): Selection {
  const edit = request.mode === "edit";
  return { model, operation: edit ? "image_edits" : "images", variant: {
    operation: edit ? "image-to-image" : "text-to-image",
    roles: [edit ? "reference_images" : "none"], images: request.images?.length ?? 0, videos: 0, audios: 0,
    mask: request.mask !== undefined,
    ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
    ...(request.background === undefined ? {} : { background: request.background }),
    ...(request.quality === undefined ? {} : { quality: request.quality }),
    ...(request.outputFormat === undefined ? {} : { outputFormat: request.outputFormat }),
    ...(request.n === undefined ? {} : { n: request.n }),
  } };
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

/** HypiHub job Endpoints for each Catalog model whose protocol HypiHub's job API translates. */
export function hypiHubJobs(provider: HypiHubProviderContext, capabilities: readonly Capability[]): ProviderEndpoint[] {
  return capabilities.flatMap((capability): ProviderEndpoint[] => {
    switch (capability.protocol.id) {
      case "video-generation.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<VideoGenerationRequest>, output: "video",
        operation: () => "videos",
        select: (request, model) => videoSelection(model, request),
        body: videoBody,
        mime: () => "video/mp4",
        usage: videoUsage,
      })];
      case "image-generation.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<ImageGenerationRequest>, output: "image",
        operation: request => request.mode === "edit" ? "image_edits" : "images",
        select: (request, model) => imageSelection(model, request),
        body: imageBody,
        usage: imageUsage,
        mime: request => request.outputFormat === "jpeg" || request.outputFormat === "jpg" ? "image/jpeg" : `image/${request.outputFormat ?? "png"}`,
      })];
      case "video-matting.v1": return [bindHypiHubJob(provider, {
        capability: capability as Capability<VideoMattingRequest>, output: "video",
        tool: { format: "format", backgroundColor: "background_color" },
        operation: () => "videos",
        select: (_request, model) => ({ model, operation: "videos" }),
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
