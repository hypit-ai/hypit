import { blobTypes } from "@hypit/hypit/blob";
import type { SurfaceAttributeVocabulary, SurfacePortVocabulary, SurfaceVocabulary } from "@hypit/hypit/markup";
import { textTypes } from "@hypit/hypit/text";
import { sealGenerationPortTable } from "@hypit/generation";
import type { GenerationPortTable, GenerationPortValue, GenerationRequest } from "@hypit/generation";
import { defineExactModelModule } from "@hypit/generation/model";
import { validateHappyWanInputs, validateHappyWanRequest } from "./validation.js";

export const happywanModuleRef = { name: "@hypit/happywan", version: "1" } as const;
export const happywanModels = ["happywan", "happywan-prime"] as const;
export type HappyWanModel = typeof happywanModels[number];

export const HAPPYWAN_RESOLUTIONS = ["480p", "720p", "1080p"] as const;
export const HAPPYWAN_ASPECT_RATIOS = ["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
export const HAPPYWAN_TASK_TYPES = ["auto", "reference", "edit", "extend"] as const;
export const HAPPYWAN_OUTPUT_FORMATS = ["mp4", "mov"] as const;
export const HAPPYWAN_DURATIONS = [-1, ...Array.from({ length: 44 }, (_item, index) => index + 2)] as const;

/**
 * Exact HappyWan & HappyWan Prime model inputs, aligned with Alibaba Cloud
 * Model Studio's video-synthesis contract:
 * - T2V, I2V (first frame, last frame, or both), omni-modal reference
 *   (up to 50 images, 10 videos <= 45s total, 10 audios <= 45s total; max 70),
 *   video editing, and video extension.
 * - Up to 45 seconds (or -1 smart duration), 480p/720p/1080p, audio toggle,
 *   return_last_frame, mp4/mov output, and watermark toggle.
 */
function happywanPortTable(model: HappyWanModel): GenerationPortTable {
  return sealGenerationPortTable({
    model,
    result: "video",
    ports: [
      { name: "prompt", value: { kind: "text", maxChars: 25_000 }, minItems: 0, maxItems: 1 },
      { name: "firstFrame", value: { kind: "media", accepts: ["image"] }, minItems: 0, maxItems: 1 },
      { name: "lastFrame", value: { kind: "media", accepts: ["image"] }, minItems: 0, maxItems: 1 },
      { name: "referenceImage", value: { kind: "media", accepts: ["image"] }, minItems: 0, maxItems: 50 },
      { name: "referenceVideo", value: { kind: "media", accepts: ["video"] }, minItems: 0, maxItems: 10 },
      { name: "referenceAudio", value: { kind: "media", accepts: ["audio"] }, minItems: 0, maxItems: 10 },
      { name: "referenceTaskType", value: { kind: "enum", values: [...HAPPYWAN_TASK_TYPES] }, minItems: 0, maxItems: 1 },
      { name: "resolution", value: { kind: "enum", values: [...HAPPYWAN_RESOLUTIONS] }, minItems: 0, maxItems: 1 },
      { name: "aspectRatio", value: { kind: "enum", values: [...HAPPYWAN_ASPECT_RATIOS] }, minItems: 0, maxItems: 1 },
      { name: "duration", value: { kind: "enum", values: [...HAPPYWAN_DURATIONS] }, minItems: 0, maxItems: 1 },
      { name: "generateAudio", value: { kind: "boolean" }, minItems: 0, maxItems: 1 },
      { name: "returnLastFrame", value: { kind: "boolean" }, minItems: 0, maxItems: 1 },
      { name: "outputFormat", value: { kind: "enum", values: [...HAPPYWAN_OUTPUT_FORMATS] }, minItems: 0, maxItems: 1 },
      { name: "watermark", value: { kind: "boolean" }, minItems: 0, maxItems: 1 },
    ],
    requires: [
      { kind: "atMostOneOf", ports: ["firstFrame", "referenceImage"] },
      { kind: "atMostOneOf", ports: ["firstFrame", "referenceVideo"] },
      { kind: "atMostOneOf", ports: ["firstFrame", "referenceAudio"] },
      { kind: "atMostOneOf", ports: ["lastFrame", "referenceImage"] },
      { kind: "atMostOneOf", ports: ["lastFrame", "referenceVideo"] },
      { kind: "atMostOneOf", ports: ["lastFrame", "referenceAudio"] },
      { kind: "weightedTotal", weights: { referenceImage: 1, referenceVideo: 1, referenceAudio: 1 }, maximum: 70 },
    ],
  });
}

export const happywanPorts: Readonly<Record<HappyWanModel, GenerationPortTable>> = {
  "happywan": happywanPortTable("happywan"),
  "happywan-prime": happywanPortTable("happywan-prime"),
};

export const happywanDefinition = defineExactModelModule({
  module: happywanModuleRef,
  endpoints: ([["standard", "happywan"], ["prime", "happywan-prime"]] as const).map(([key, model]) => ({
    key,
    requestTypeName: model === "happywan" ? "HappyWanRequest" : "HappyWanPrimeRequest",
    producerName: `request-${model}`,
    ports: happywanPorts[model],
    validateInputs: validateHappyWanInputs,
    validateRequest: validateHappyWanRequest,
  })),
});

export const happywanEndpoints = happywanDefinition.endpoints;
export const happywanEndpointsByModel = {
  "happywan": happywanEndpoints.standard!,
  "happywan-prime": happywanEndpoints.prime!,
} as const;
export const happywanComponent = happywanDefinition.component;
export const happywanManifest = happywanDefinition.manifest;

export function sealHappyWanRequest(
  model: HappyWanModel,
  ports: Readonly<Record<string, readonly GenerationPortValue[]>>,
): GenerationRequest {
  return happywanEndpointsByModel[model].sealRequest(ports);
}

const surfaceOutputs = Object.values(happywanEndpoints).flatMap((endpoint) => [
  endpoint.draftType,
  ...Object.values(endpoint.mediaBindings).map((binding) => binding.type),
]);

function declaration(name: string, tag: string, vocabulary: SurfaceVocabulary) {
  return {
    name,
    tag,
    mode: "structured" as const,
    outputs: surfaceOutputs,
    vocabulary,
  };
}

const modelAttribute: SurfaceAttributeVocabulary = {
  name: "model",
  kind: "literal",
  required: false,
  values: ["standard", "happywan", "prime", "happywan-prime"],
  summary: "Selects HappyWan Standard (`happywan`, default) or Prime (`happywan-prime`).",
};

const commonAttributes: readonly SurfaceAttributeVocabulary[] = [
  { name: "id", kind: "identifier", required: true, summary: "Names the generated video Artifact." },
  modelAttribute,
  { name: "duration", kind: "literal", required: false, summary: "Output duration: `-1` for smart duration (default) or an integer from 2 to 45 seconds." },
  { name: "resolution", kind: "literal", required: false, values: [...HAPPYWAN_RESOLUTIONS], summary: "Output resolution tier (`480p`, `720p`, or `1080p`; defaults to `1080p`)." },
  { name: "aspect-ratio", kind: "literal", required: false, values: [...HAPPYWAN_ASPECT_RATIOS], summary: "Output aspect ratio (`adaptive` default, or `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`)." },
  { name: "generate-audio", kind: "literal", required: false, values: ["true", "false"], summary: "Whether output video includes audio; defaults to `true`." },
  { name: "return-last-frame", kind: "literal", required: false, values: ["true", "false"], summary: "Whether the upstream also produces a JPEG last-frame image; defaults to `false`." },
  { name: "output-format", kind: "literal", required: false, values: [...HAPPYWAN_OUTPUT_FORMATS], summary: "Output container format (`mp4` default or `mov`)." },
  { name: "watermark", kind: "literal", required: false, values: ["true", "false"], summary: "Whether to add a watermark; defaults to `false`." },
];

const videoPort: readonly SurfacePortVocabulary[] = [
  { name: "video", type: blobTypes.blob, summary: "Generated video Artifact, addressed as `<id>.video`." },
];

export const happywanMarkupSurfaces = [
  declaration("text-video", "TextVideo", {
    summary: "Generates a video from a Text prompt with HappyWan or HappyWan Prime (up to 45s).",
    attributes: [
      { name: "prompt", kind: "reference", required: true, accepts: [textTypes.text], summary: "Text describing the video to generate (up to 25,000 characters)." },
      ...commonAttributes,
    ],
    ports: videoPort,
    example: `<hw:TextVideo id="scene" model="happywan" prompt={brief} duration="5" resolution="1080p" aspect-ratio="16:9" />`,
  }),
  declaration("frame-video", "FrameVideo", {
    summary: "Generates a video anchored by a first frame, a last frame, or both with HappyWan or HappyWan Prime.",
    attributes: [
      { name: "prompt", kind: "reference", required: false, accepts: [textTypes.text], summary: "Optional Text describing motion and camera direction." },
      { name: "first-frame", kind: "reference", required: false, accepts: [blobTypes.blob], summary: "First-frame image Artifact." },
      { name: "last-frame", kind: "reference", required: false, accepts: [blobTypes.blob], summary: "Last-frame image Artifact (may be used alone or with first-frame)." },
      ...commonAttributes,
    ],
    ports: videoPort,
    example: `<hw:FrameVideo id="scene" model="happywan-prime" prompt={brief} first-frame={start} last-frame={end} duration="5" resolution="1080p" aspect-ratio="adaptive" />`,
  }),
  declaration("reference-video", "ReferenceVideo", {
    summary: "Generates, edits, or extends a video from omni-modal image, video, and audio references (up to 50 images, 10 videos, 10 audios; total <= 70).",
    attributes: [
      { name: "prompt", kind: "reference", required: false, accepts: [textTypes.text], summary: "Optional Text citing references in order (e.g. 图1, 视频1, 音频1)." },
      { name: "reference-task-type", kind: "literal", required: false, values: [...HAPPYWAN_TASK_TYPES], summary: "Task mode: `auto` (default), `reference`, `edit`, or `extend`." },
      ...commonAttributes,
    ],
    children: [{
      tag: "Reference",
      cardinality: "many" as const,
      summary: "Declares one ordered image, video, or audio reference.",
      attributes: [
        { name: "image", kind: "reference", required: false, accepts: [blobTypes.blob], summary: "Reference image Artifact (up to 50, <= 30 MB each)." },
        { name: "video", kind: "reference", required: false, accepts: [blobTypes.blob], summary: "Reference video Artifact (up to 10, <= 45s total, <= 200 MB each)." },
        { name: "audio", kind: "reference", required: false, accepts: [blobTypes.blob], summary: "Reference audio Artifact (up to 10, <= 45s total, <= 15 MB each)." },
      ],
    }],
    ports: videoPort,
    example: `<hw:ReferenceVideo id="scene" model="happywan" prompt={brief} reference-task-type="reference" duration="8" resolution="1080p">\n  <hw:Reference image={subject} />\n  <hw:Reference video={motion} />\n  <hw:Reference audio={voice} />\n</hw:ReferenceVideo>`,
  }),
] as const;

export * from "./surface.js";
export * from "./validation.js";
