import type { PublicationResource } from "./index.js";
import type { CapabilityOutput, ModelField } from "./model.js";
import { modelObject, modelOption, modelText, type ModelReference } from "./model-media.js";

export type MediaKind = "image" | "video" | "audio";
export type CapabilityProtocolCategory = "generative" | "processing" | "analysis";
export type CapabilityProtocolSurface = "execution" | "canvas";

export const depthPixelEncodings = ["grayscale", "colormap", "unknown"] as const;
export type DepthPixelEncoding = typeof depthPixelEncodings[number];

export const depthMetrics = ["inverse-depth", "disparity", "linear-depth", "unknown"] as const;
export type DepthMetric = typeof depthMetrics[number];

export const depthNormalizations = ["per-frame", "per-clip", "metric", "unknown"] as const;
export type DepthNormalization = typeof depthNormalizations[number];

/** Pixel encoding metadata published alongside a `video-depth.v1` video for downstream `<signal>` depth shaders. */
export type VideoDepthEncodingMetadata = {
  readonly pixelEncoding: DepthPixelEncoding;
  readonly metric: DepthMetric;
  readonly normalization: DepthNormalization;
  readonly colormap?: string;
  readonly rangeMeters?: readonly [near: number, far: number];
};

export type VideoDepthOutputValue = {
  readonly videos: readonly string[];
  readonly depth: VideoDepthEncodingMetadata;
};

/** One request field a protocol defines; a Capability Descriptor declares a subset of these fields. */
export type ProtocolField = {
  readonly kind: ModelField["kind"];
  readonly media?: MediaKind;
  /** Closed vocabulary for choice fields whose values carry protocol meaning, such as `mode`. */
  readonly choices?: readonly string[];
};

/**
 * A request and output vocabulary shared by models and backends. A model declares one protocol; a backend
 * that implements the protocol can translate every request the descriptor accepts.
 */
export type CapabilityProtocol = {
  readonly id: string;
  readonly category: CapabilityProtocolCategory;
  /** Product surfaces exposing this protocol (`canvas` only exposes generative recipe protocols). */
  readonly surfaces: readonly CapabilityProtocolSurface[];
  /** Deterministic display ordering across protocols. */
  readonly order: number;
  readonly fields: Readonly<Record<string, ProtocolField>>;
  readonly required: readonly string[];
  readonly outputs: Readonly<Record<string, CapabilityOutput>>;
};

function readNamedMediaResources(
  kind: MediaKind,
  names: unknown,
  resources: Readonly<Record<string, PublicationResource>>,
): string[] {
  if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length
    || names.length !== Object.keys(resources).length) {
    throw new Error(`Expected named ${kind} output resources.`);
  }
  for (const name of names) {
    if (typeof name !== "string" || !Object.hasOwn(resources, name)
      || !resources[name]!.mediaType.startsWith(`${kind}/`) || resources[name]!.size === 0) {
      throw new Error(`Generated ${kind} contains an invalid resource.`);
    }
  }
  return names as string[];
}

function generatedMedia(kind: MediaKind): Readonly<Record<string, CapabilityOutput>> {
  const field = `${kind}s`;
  return {
    [kind]: {
      type: `@hypit/execution/generated-${field}`,
      media: kind,
      read(value, resources) {
        const names = modelObject(value, `Generated ${field}`, [field])[field];
        return { [field]: readNamedMediaResources(kind, names, resources) };
      },
    },
  };
}

/** Publication resource name of a `transcription.v1` output. */
export const transcriptResource = "transcript";

const transcriptOutput: Readonly<Record<string, CapabilityOutput>> = {
  transcript: {
    type: "transcription.v1/transcript",
    read(value, resources: Readonly<Record<string, PublicationResource>>) {
      if (value !== null || Object.keys(resources).length !== 1 || resources[transcriptResource]?.mediaType !== "application/json") {
        throw new Error("Transcript output requires one named JSON resource.");
      }
      return null;
    },
  },
};

function readVideoDepthMetadata(value: unknown): VideoDepthEncodingMetadata {
  const obj = modelObject(value, "Depth video metadata", ["pixelEncoding", "metric", "normalization", "colormap", "rangeMeters"]);
  const pixelEncoding = modelOption(obj.pixelEncoding, "depth.pixelEncoding", depthPixelEncodings);
  const metric = modelOption(obj.metric, "depth.metric", depthMetrics);
  const normalization = modelOption(obj.normalization, "depth.normalization", depthNormalizations);
  let colormap: string | undefined;
  if (obj.colormap !== undefined) {
    if (pixelEncoding !== "colormap") {
      throw new Error("depth.colormap is only valid when pixelEncoding is colormap.");
    }
    colormap = modelText(obj.colormap, "depth.colormap", 64);
  }
  let rangeMeters: readonly [number, number] | undefined;
  if (obj.rangeMeters !== undefined) {
    if (normalization !== "metric") {
      throw new Error("depth.rangeMeters is only valid when normalization is metric.");
    }
    if (!Array.isArray(obj.rangeMeters) || obj.rangeMeters.length !== 2
      || typeof obj.rangeMeters[0] !== "number" || !Number.isFinite(obj.rangeMeters[0])
      || typeof obj.rangeMeters[1] !== "number" || !Number.isFinite(obj.rangeMeters[1])
      || obj.rangeMeters[0] < 0 || obj.rangeMeters[0] >= obj.rangeMeters[1]) {
      throw new Error("depth.rangeMeters must be a [near, far] pair with 0 <= near < far.");
    }
    rangeMeters = [obj.rangeMeters[0], obj.rangeMeters[1]];
  }
  return {
    pixelEncoding,
    metric,
    normalization,
    ...(colormap === undefined ? {} : { colormap }),
    ...(rangeMeters === undefined ? {} : { rangeMeters }),
  };
}

const depthVideoOutput: Readonly<Record<string, CapabilityOutput>> = {
  video: {
    type: "video-depth.v1/depth-video",
    media: "video",
    read(value, resources) {
      const obj = modelObject(value, "Depth video output", ["videos", "depth"]);
      const videos = readNamedMediaResources("video", obj.videos, resources);
      const depth = readVideoDepthMetadata(obj.depth);
      return { videos, depth };
    },
  },
};

const text = { kind: "text" } as const;
const choice = { kind: "choice" } as const;
const flag = { kind: "boolean" } as const;
const number = { kind: "number" } as const;

const protocols = {
  "image-generation.v1": {
    id: "image-generation.v1",
    category: "generative",
    surfaces: ["execution", "canvas"],
    order: 0,
    fields: {
      mode: { kind: "choice", choices: ["text", "edit"] },
      prompt: text, aspectRatio: choice, resolution: choice, quality: choice, background: choice, outputFormat: choice,
      n: number, watermark: flag, nsfwCheck: flag,
      images: { kind: "resources", media: "image" },
      mask: { kind: "resource", media: "image" },
    },
    required: ["mode", "prompt"],
    outputs: generatedMedia("image"),
  },
  "video-generation.v1": {
    id: "video-generation.v1",
    category: "generative",
    surfaces: ["execution", "canvas"],
    order: 1,
    fields: {
      mode: { kind: "choice", choices: ["text", "frames", "references", "edit", "extend"] },
      prompt: text, duration: number, resolution: choice, aspectRatio: choice, outputFormat: choice,
      generateAudio: flag, watermark: flag, webSearch: flag, seed: number,
      firstFrame: { kind: "resource", media: "image" },
      lastFrame: { kind: "resource", media: "image" },
      referenceImages: { kind: "resources", media: "image" },
      referenceVideos: { kind: "resources", media: "video" },
      referenceAudios: { kind: "resources", media: "audio" },
    },
    required: ["mode", "prompt"],
    outputs: generatedMedia("video"),
  },
  "speech-generation.v1": {
    id: "speech-generation.v1",
    category: "generative",
    surfaces: ["execution", "canvas"],
    order: 2,
    fields: {
      mode: { kind: "choice", choices: ["voice", "design", "clone"] },
      text,
      voice: text,
      description: text,
      referenceImage: { kind: "resource", media: "image" },
      references: { kind: "resources", media: "audio" },
      title: text,
      language: text,
      autoGenerateText: flag,
      outputFormat: choice,
      sampleRate: number,
      bitrate: number,
      speed: number,
      volume: number,
      enhanceAudio: flag,
      n: number,
      guidanceScale: number,
      seed: number,
    },
    required: ["mode"],
    outputs: generatedMedia("audio"),
  },
  "music-generation.v1": {
    id: "music-generation.v1",
    category: "generative",
    surfaces: ["execution", "canvas"],
    order: 3,
    fields: {
      mode: { kind: "choice", choices: ["text", "cover"] },
      prompt: text,
      lyrics: text,
      instrumental: flag,
      referenceAudios: { kind: "resources", media: "audio" },
      duration: number,
      n: number,
      title: text,
      language: text,
      outputFormat: choice,
      seed: number,
    },
    required: ["mode"],
    outputs: generatedMedia("audio"),
  },
  "sound-effect.v1": {
    id: "sound-effect.v1",
    category: "generative",
    surfaces: ["execution", "canvas"],
    order: 4,
    fields: {
      prompt: text,
      duration: number,
      loop: flag,
      promptInfluence: number,
      outputFormat: choice,
      seed: number,
    },
    required: ["prompt"],
    outputs: generatedMedia("audio"),
  },
  "video-matting.v1": {
    id: "video-matting.v1",
    category: "processing",
    surfaces: ["execution"],
    order: 5,
    fields: {
      source: { kind: "resource", media: "video" },
      outputFormat: choice,
      backgroundColor: choice,
    },
    required: ["source"],
    outputs: generatedMedia("video"),
  },
  "video-enhance.v1": {
    id: "video-enhance.v1",
    category: "processing",
    surfaces: ["execution"],
    order: 6,
    fields: {
      source: { kind: "resource", media: "video" },
      // Generic enhancement intent fields
      scale: number,
      resolution: choice,
      fps: number,
      fpsMultiplier: number,
      quality: choice,
      outputFormat: choice,
      // Capability-specific optional fields projected via model card restrictions
      scene: choice,
      style: choice,
      bitrateLevel: choice,
      alignSourceSpec: flag,
    },
    required: ["source"],
    outputs: generatedMedia("video"),
  },
  "audio-separate.v1": {
    id: "audio-separate.v1",
    category: "processing",
    surfaces: ["execution"],
    order: 7,
    fields: {
      source: { kind: "resource", media: "audio" },
      scene: choice,
      outputFormat: choice,
    },
    required: ["source"],
    outputs: generatedMedia("audio"),
  },
  "video-depth.v1": {
    id: "video-depth.v1",
    category: "analysis",
    surfaces: ["execution"],
    order: 8,
    fields: {
      source: { kind: "resource", media: "video" },
      quality: choice,
    },
    required: ["source"],
    outputs: depthVideoOutput,
  },
  "transcription.v1": {
    id: "transcription.v1",
    category: "analysis",
    surfaces: ["execution"],
    order: 9,
    fields: {
      source: { kind: "resource", media: "audio" },
      language: text,
      prompt: text,
      temperature: number,
      diarization: flag,
      minSpeakers: number,
      maxSpeakers: number,
    },
    required: ["source"],
    outputs: transcriptOutput,
  },
} satisfies Record<string, CapabilityProtocol>;

export type CapabilityProtocolId = keyof typeof protocols;
export const capabilityProtocols: Readonly<Record<string, CapabilityProtocol>> = Object.freeze(protocols);
export const capabilityProtocolIds: readonly CapabilityProtocolId[] = Object.freeze(
  Object.keys(protocols) as CapabilityProtocolId[],
);

export function isCapabilityProtocolId(value: string): value is CapabilityProtocolId {
  return Object.hasOwn(capabilityProtocols, value);
}

/** The single media kind a protocol generates, when it generates media. */
export function protocolMedia(protocol: CapabilityProtocol): MediaKind | undefined {
  const media = Object.values(protocol.outputs).flatMap(output => output.media === undefined ? [] : [output.media]);
  return media.length === 1 ? media[0] : undefined;
}

export type VideoGenerationRequest = {
  readonly mode: "text" | "frames" | "references" | "edit" | "extend";
  readonly prompt: string;
  readonly duration?: number;
  readonly resolution?: string;
  readonly aspectRatio?: string;
  readonly outputFormat?: string;
  readonly generateAudio?: boolean;
  readonly watermark?: boolean;
  readonly webSearch?: boolean;
  readonly seed?: number;
  readonly firstFrame?: ModelReference;
  readonly lastFrame?: ModelReference;
  readonly referenceImages?: readonly ModelReference[];
  readonly referenceVideos?: readonly ModelReference[];
  readonly referenceAudios?: readonly ModelReference[];
};

export type ImageGenerationRequest = {
  readonly mode: "text" | "edit";
  readonly prompt: string;
  readonly aspectRatio?: string;
  readonly resolution?: string;
  readonly quality?: string;
  readonly background?: string;
  readonly outputFormat?: string;
  readonly n?: number;
  readonly watermark?: boolean;
  readonly nsfwCheck?: boolean;
  readonly images?: readonly ModelReference[];
  readonly mask?: ModelReference;
};

export type SpeechGenerationRequest = {
  readonly mode: "voice" | "design" | "clone";
  readonly text?: string;
  readonly voice?: string;
  readonly description?: string;
  readonly referenceImage?: ModelReference;
  readonly references?: readonly ModelReference[];
  readonly title?: string;
  readonly language?: string;
  readonly autoGenerateText?: boolean;
  readonly outputFormat?: string;
  readonly sampleRate?: number;
  readonly bitrate?: number;
  readonly speed?: number;
  readonly volume?: number;
  readonly enhanceAudio?: boolean;
  readonly n?: number;
  readonly guidanceScale?: number;
  readonly seed?: number;
};

export type MusicGenerationRequest = {
  readonly mode: "text" | "cover";
  readonly prompt?: string;
  readonly lyrics?: string;
  readonly instrumental?: boolean;
  readonly referenceAudios?: readonly ModelReference[];
  readonly duration?: number;
  readonly n?: number;
  readonly title?: string;
  readonly language?: string;
  readonly outputFormat?: string;
  readonly seed?: number;
};

export type SoundEffectRequest = {
  readonly prompt: string;
  readonly duration?: number;
  readonly loop?: boolean;
  readonly promptInfluence?: number;
  readonly outputFormat?: string;
  readonly seed?: number;
};

export type VideoMattingRequest = {
  readonly source: ModelReference;
  readonly outputFormat?: string;
  readonly backgroundColor?: string;
};

export type VideoEnhanceRequest = {
  readonly source: ModelReference;
  readonly scale?: number;
  readonly resolution?: string;
  readonly fps?: number;
  readonly fpsMultiplier?: number;
  readonly quality?: string;
  readonly outputFormat?: string;
  readonly scene?: string;
  readonly style?: string;
  readonly bitrateLevel?: string;
  readonly alignSourceSpec?: boolean;
};

export type AudioSeparateRequest = {
  readonly source: ModelReference;
  readonly scene?: string;
  readonly outputFormat?: string;
};

export type VideoDepthRequest = {
  readonly source: ModelReference;
  readonly quality?: string;
};

export type TranscriptionRequest = {
  readonly source: ModelReference;
  readonly language?: string;
  readonly prompt?: string;
  readonly temperature?: number;
  readonly diarization?: boolean;
  readonly minSpeakers?: number;
  readonly maxSpeakers?: number;
};
