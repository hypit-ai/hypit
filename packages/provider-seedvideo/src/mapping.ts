import type { ModuleRef } from "@hypit/hypit/protocol";
import type { GenerationWireMapping } from "@hypit/generation";

const SEEDANCE: ModuleRef = { name: "@hypit/seedance", version: "1" };
const MINIMAX: ModuleRef = { name: "@hypit/minimax-h3", version: "1" };

/**
 * SeedVideoAPI model mappings for Hypit 0.3.1 capabilities.
 * All video capabilities submit to the unified async gateway endpoint `POST /v1/videos/generations`
 * and poll `GET /v1/videos/tasks/{task_id}`. Real-human portrait references are supported on both
 * `hailuo-h3` and `seedance-2.5-pro-flat`.
 */
export const seedVideoMappings: readonly GenerationWireMapping[] = [
  {
    capability: { module: MINIMAX, name: "minimax-h3" },
    result: "video",
    routes: [{ model: "hailuo-h3" }],
    fields: {
      prompt: { as: "value", field: "prompt" },
      duration: { as: "value", field: "duration" },
      resolution: { as: "value", field: "resolution", whenAbsent: "720p" },
      aspectRatio: { as: "value", field: "aspect_ratio", whenAbsent: "9:16" },
      referenceImage: { as: "urlArray", field: "reference_image" },
      referenceVideo: { as: "urlArray", field: "reference_video" },
      referenceAudio: { as: "urlArray", field: "reference_audio" },
      firstFrame: { as: "url", field: "first_frame" },
      lastFrame: { as: "url", field: "last_frame" },
    },
  },
  {
    capability: { module: SEEDANCE, name: "seedance-2.5" },
    result: "video",
    routes: [{ model: "seedance-2.5-pro-flat" }],
    fields: {
      prompt: { as: "value", field: "prompt" },
      referenceImage: { as: "urlArray", field: "reference_image", resourceFields: ["personReference"] },
      referenceVideo: { as: "urlArray", field: "reference_video", resourceFields: ["personReference"] },
      referenceAudio: { as: "urlArray", field: "reference_audio" },
      firstFrame: { as: "url", field: "first_frame", resourceFields: ["personReference"] },
      lastFrame: { as: "url", field: "last_frame", resourceFields: ["personReference"] },
      resolution: { as: "value", field: "resolution", whenAbsent: "720p" },
      aspectRatio: { as: "value", field: "aspect_ratio", whenAbsent: "9:16" },
      duration: { as: "value", field: "duration" },
      generateAudio: { as: "value", field: "generate_audio" },
      webSearch: { as: "value", field: "web_search" },
    },
  },
];
