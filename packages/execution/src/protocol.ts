import type { PublicationResource } from "./index.js";
import type { CapabilityOutput, ModelField } from "./model.js";
import { modelObject, type ModelReference } from "./model-media.js";

export type MediaKind = "image" | "video" | "audio";

/** One request field a protocol defines; a Capability Descriptor declares a subset of these fields. */
export type ProtocolField = {
  readonly kind: ModelField["kind"];
  readonly media?: MediaKind;
  /** Closed vocabulary for choice fields whose values carry protocol meaning, such as `mode`. */
  readonly choices?: readonly string[];
};

/**
 * A request and output vocabulary shared by models and Endpoints. A model declares one protocol; an Endpoint
 * that implements the protocol can translate every request the descriptor accepts.
 */
export type CapabilityProtocol = {
  readonly id: string;
  readonly fields: Readonly<Record<string, ProtocolField>>;
  readonly required: readonly string[];
  readonly outputs: Readonly<Record<string, CapabilityOutput>>;
};

function generatedMedia(kind: MediaKind): Readonly<Record<string, CapabilityOutput>> {
  const field = `${kind}s`;
  return {
    [kind]: {
      type: `@hypit/execution/generated-${field}`,
      media: kind,
      read(value, resources) {
        const names = modelObject(value, `Generated ${field}`, [field])[field];
        if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length
          || names.length !== Object.keys(resources).length) throw new Error(`Expected named ${kind} output resources.`);
        for (const name of names) {
          if (typeof name !== "string" || !Object.hasOwn(resources, name)
            || !resources[name]!.mediaType.startsWith(`${kind}/`) || resources[name]!.size === 0) {
            throw new Error(`Generated ${kind} contains an invalid resource.`);
          }
        }
        return { [field]: names as string[] };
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

const text = { kind: "text" } as const;
const choice = { kind: "choice" } as const;
const flag = { kind: "boolean" } as const;
const number = { kind: "number" } as const;

const protocols = {
  "video-generation.v1": {
    id: "video-generation.v1",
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
  "image-generation.v1": {
    id: "image-generation.v1",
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
  "speech-generation.v1": {
    id: "speech-generation.v1",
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
      format: choice,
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
      format: choice,
      seed: number,
    },
    required: ["mode"],
    outputs: generatedMedia("audio"),
  },
  "sound-effect.v1": {
    id: "sound-effect.v1",
    fields: {
      prompt: text,
      duration: number,
      loop: flag,
      promptInfluence: number,
      format: choice,
      seed: number,
    },
    required: ["prompt"],
    outputs: generatedMedia("audio"),
  },
  "video-matting.v1": {
    id: "video-matting.v1",
    fields: { source: { kind: "resource", media: "video" }, format: choice, backgroundColor: choice },
    required: ["source"],
    outputs: generatedMedia("video"),
  },
  "transcription.v1": {
    id: "transcription.v1",
    fields: {
      audio: { kind: "resource", media: "audio" },
      language: text,
      prompt: text,
      temperature: number,
      diarization: flag,
      minSpeakers: number,
      maxSpeakers: number,
    },
    required: ["audio"],
    outputs: transcriptOutput,
  },
} satisfies Record<string, CapabilityProtocol>;

export type CapabilityProtocolId = keyof typeof protocols;
export const capabilityProtocols: Readonly<Record<string, CapabilityProtocol>> = Object.freeze(protocols);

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
  readonly format?: string;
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
  readonly format?: string;
  readonly seed?: number;
};

export type SoundEffectRequest = {
  readonly prompt: string;
  readonly duration?: number;
  readonly loop?: boolean;
  readonly promptInfluence?: number;
  readonly format?: string;
  readonly seed?: number;
};
export type VideoMattingRequest = { readonly source: ModelReference; readonly format?: string; readonly backgroundColor?: string };
export type TranscriptionRequest = {
  readonly audio: ModelReference;
  readonly language?: string;
  readonly prompt?: string;
  readonly temperature?: number;
  readonly diarization?: boolean;
  readonly minSpeakers?: number;
  readonly maxSpeakers?: number;
};
