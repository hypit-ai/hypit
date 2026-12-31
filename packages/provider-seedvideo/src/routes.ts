import {
  compileWireRequest,
  generationTypes,
  sealGeneratedVideoSet,
  selectWireModelForRequest,
} from "@hypit/generation";
import type { GenerationArtifactUrlResolver, GenerationRequest, GenerationWireMapping } from "@hypit/generation";
import { canonicalize } from "@hypit/hypit/protocol";
import type { BlobRef, CapabilityRef, CanonicalValue, StoredValue, TypeRef } from "@hypit/hypit/protocol";
import type { EndpointRequest, EndpointSupport } from "@hypit/hypit/endpoint";

import { seedVideoMappings } from "./mapping.js";

export type SeedVideoPreparedRequest = {
  readonly model: string;
  readonly compile: (resolve: GenerationArtifactUrlResolver) => Promise<Record<string, unknown>>;
};

export type SeedVideoMediaLimits = {
  readonly image: number;
  readonly video: number;
  readonly audio: number;
  readonly body: number;
  readonly maxImages: number;
  readonly maxVideos: number;
  readonly maxAudios: number;
};

const MB = 1_000_000;

export const seedVideoMediaLimits: Readonly<Record<string, SeedVideoMediaLimits>> = {
  "hailuo-h3": {
    image: 20 * MB,
    video: 20 * MB,
    audio: 15 * MB,
    body: 32 * MB,
    maxImages: 9,
    maxVideos: 3,
    maxAudios: 3,
  },
  "seedance-2.5-pro-flat": {
    image: 20 * MB,
    video: 20 * MB,
    audio: 20 * MB,
    body: 32 * MB,
    maxImages: 30,
    maxVideos: 10,
    maxAudios: 10,
  },
};

export type SeedVideoRoute = GenerationWireMapping & {
  readonly key: string;
  readonly returns: TypeRef;
  readonly model: string;
  readonly mediaLimits: SeedVideoMediaLimits;
  readonly supports: (request: EndpointRequest) => EndpointSupport;
  readonly prepare: (constraints: CanonicalValue) => SeedVideoPreparedRequest;
  readonly packageResult: (artifacts: readonly BlobRef[]) => StoredValue;
};

function scalar(request: GenerationRequest, port: string): string | number | boolean | undefined {
  const value = request.ports[port]?.[0];
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : undefined;
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function portCount(request: GenerationRequest, port: string): number {
  return request.ports[port]?.length ?? 0;
}

function rejection(mapping: GenerationWireMapping, request: GenerationRequest): string | undefined {
  const model = mapping.routes[0]!.model;
  const limits = seedVideoMediaLimits[model]!;
  const duration = Number(scalar(request, "duration"));
  const imageCount = portCount(request, "firstFrame") + portCount(request, "lastFrame") + portCount(request, "referenceImage");
  const videoCount = portCount(request, "referenceVideo");
  const audioCount = portCount(request, "referenceAudio");

  if (imageCount > limits.maxImages) {
    return `SeedVideoAPI ${model} accepts up to ${limits.maxImages} images (got ${imageCount})`;
  }
  if (videoCount > limits.maxVideos) {
    return `SeedVideoAPI ${model} accepts up to ${limits.maxVideos} reference videos (got ${videoCount})`;
  }
  if (audioCount > limits.maxAudios) {
    return `SeedVideoAPI ${model} accepts up to ${limits.maxAudios} reference audios (got ${audioCount})`;
  }
  if (model === "hailuo-h3" && (!Number.isFinite(duration) || duration < 4 || duration > 15)) {
    return `SeedVideoAPI hailuo-h3 supports durations from 4 to 15 seconds (got ${String(scalar(request, "duration"))})`;
  }
  if (model === "seedance-2.5-pro-flat" && (!Number.isFinite(duration) || duration < 5 || duration > 30)) {
    return `SeedVideoAPI seedance-2.5-pro-flat supports durations from 5 to 30 seconds (got ${String(scalar(request, "duration"))})`;
  }
  return undefined;
}

function buildSeedVideoBody(model: string, input: Record<string, unknown>): Record<string, unknown> {
  const images = [
    ...(typeof input.first_frame === "string" ? [input.first_frame] : []),
    ...strings(input.reference_image),
    ...(typeof input.last_frame === "string" ? [input.last_frame] : []),
  ];
  const videos = strings(input.reference_video);
  const audios = strings(input.reference_audio);
  const ratio = typeof input.aspect_ratio === "string" && input.aspect_ratio !== "adaptive"
    ? input.aspect_ratio
    : "9:16";
  const resolution = typeof input.resolution === "string" && ["480p", "720p", "1080p", "4k"].includes(input.resolution.toLowerCase())
    ? input.resolution.toLowerCase()
    : "720p";

  return {
    model,
    prompt: input.prompt,
    resolution,
    duration: Number(input.duration),
    aspect_ratio: ratio,
    ...(images.length > 0 ? { images } : {}),
    ...(videos.length > 0 ? { videos } : {}),
    ...(audios.length > 0 ? { audios } : {}),
  };
}

function capabilityKey(capability: CapabilityRef): string {
  return `${capability.module.name}@${capability.module.version}#${capability.name}`;
}

export const seedVideoRoutes: readonly SeedVideoRoute[] = seedVideoMappings.map((mapping) => {
  const model = mapping.routes[0]!.model;
  return {
    ...mapping,
    key: capabilityKey(mapping.capability),
    returns: generationTypes.videoSet,
    model,
    mediaLimits: seedVideoMediaLimits[model]!,
    supports: (request) => {
      const reason = rejection(mapping, request.constraints as unknown as GenerationRequest);
      return reason === undefined ? { status: "supported" } : { status: "unsupported", reason };
    },
    prepare: (constraints) => {
      const request = constraints as unknown as GenerationRequest;
      const reason = rejection(mapping, request);
      if (reason !== undefined) throw new Error(reason);
      const selectedModel = selectWireModelForRequest(mapping, request);
      return {
        model: selectedModel,
        compile: async (resolve) => buildSeedVideoBody(
          selectedModel,
          (await compileWireRequest(mapping, request, resolve)).input as Record<string, unknown>,
        ),
      };
    },
    packageResult: (artifacts) => ({
      kind: "inline",
      value: canonicalize(sealGeneratedVideoSet({ videos: artifacts })),
    }),
  };
});

const byCapability = new Map(seedVideoRoutes.map((route) => [route.key, route]));

export function seedVideoRouteForCapability(capability: CapabilityRef): SeedVideoRoute | undefined {
  return byCapability.get(capabilityKey(capability));
}
