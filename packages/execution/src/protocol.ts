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
    type: "@hypit/timed-transcript/transcript",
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

export const capabilityProtocols: Readonly<Record<string, CapabilityProtocol>> = Object.freeze({
  "video-generation.v1": {
    id: "video-generation.v1",
    fields: {
      mode: { kind: "choice", choices: ["text", "frames", "references"] },
      prompt: text, duration: number, resolution: choice, aspectRatio: choice,
      generateAudio: flag, webSearch: flag, seed: number,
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
  "speech-synthesis.v1": {
    id: "speech-synthesis.v1",
    fields: { text, voice: text, format: choice },
    required: ["text"],
    outputs: generatedMedia("audio"),
  },
  "voice-design.v1": {
    id: "voice-design.v1",
    fields: { description: text, text, language: text, autoGenerateText: flag, format: choice },
    required: ["description"],
    outputs: generatedMedia("audio"),
  },
  "voice-clone.v1": {
    id: "voice-clone.v1",
    fields: { references: { kind: "resources", media: "audio" }, text, title: text, format: choice },
    required: ["references", "text"],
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
    fields: { audio: { kind: "resource", media: "audio" }, language: text, prompt: text },
    required: ["audio"],
    outputs: transcriptOutput,
  },
});

/** The single media kind a protocol generates, when it generates media. */
export function protocolMedia(protocol: CapabilityProtocol): MediaKind | undefined {
  const media = Object.values(protocol.outputs).flatMap(output => output.media === undefined ? [] : [output.media]);
  return media.length === 1 ? media[0] : undefined;
}

export type VideoGenerationRequest = {
  readonly mode: "text" | "frames" | "references";
  readonly prompt: string;
  readonly duration?: number;
  readonly resolution?: string;
  readonly aspectRatio?: string;
  readonly generateAudio?: boolean;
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

export type SpeechSynthesisRequest = { readonly text: string; readonly voice?: string; readonly format?: string };
export type VoiceDesignRequest = {
  readonly description: string;
  readonly text?: string;
  readonly language?: string;
  readonly autoGenerateText?: boolean;
  readonly format?: string;
};
export type VoiceCloneRequest = {
  readonly references: readonly ModelReference[];
  readonly text: string;
  readonly title?: string;
  readonly format?: string;
};
export type VideoMattingRequest = { readonly source: ModelReference; readonly format?: string; readonly backgroundColor?: string };
export type TranscriptionRequest = { readonly audio: ModelReference; readonly language?: string; readonly prompt?: string };
