import type { ImageGenerationRequest, VideoGenerationRequest } from "@hypit/execution/model";
import type { Selection } from "./catalog.js";
import { record } from "./client.js";

type Row = Readonly<Record<string, unknown>>;

export type ModelOperation = {
  readonly model: string;
  readonly operation: string;
  readonly quality?: string;
  readonly specification: Row;
  readonly pricing: Row | undefined;
};

export type VisualVariant = {
  readonly mode: string;
  readonly variant: Row;
  readonly member?: ModelOperation;
};

const modes = new Map([
  ["text-to-image", "text"], ["image-to-image", "edit"],
  ["text-to-video", "text"], ["image-to-video", "frames"], ["reference-to-video", "references"],
  ["video-edit", "edit"], ["video-extend", "extend"],
]);

/** A family member's specification may also describe other operations. They have their own rates. */
export function readOperations(value: unknown, id: string): readonly ModelOperation[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`Invalid HypiHub operations for ${id}.`);
  if (value.length === 0) return [];
  return value.map(raw => {
    const row = record(raw, `operation of ${id}`);
    const { model, operation, quality, specification, pricing } = row;
    for (const field of Object.keys(row)) {
      if (!["model", "operation", "quality", "specification", "pricing"].includes(field)) {
        throw new Error(`Unexpected HypiHub operation field ${field} for ${id}.`);
      }
    }
    if (typeof model !== "string" || !model.trim() || typeof operation !== "string" || !operation.trim()
      || (quality !== undefined && (typeof quality !== "string" || !quality.trim()))) {
      throw new Error(`Invalid HypiHub operation for ${id}.`);
    }
    const spec = record(specification, `specification of ${model}`);
    if (spec.revision !== "media/1" || spec.model !== model) throw new Error(`Invalid operation specification for ${model}.`);
    return { model, operation, ...(quality === undefined ? {} : { quality }), specification: spec,
      pricing: pricing == null ? undefined : record(pricing, `price of ${model}`) };
  });
}

export function visualVariants(specification: Row | undefined, operations: readonly ModelOperation[]): VisualVariant[] {
  const named = operations.filter(member => member.operation !== "provider-defined");
  // Some families explicitly advertise ordinary references but serve them on their image-to-video route.
  const referencesOnImageRoute = !named.some(item => item.operation === "reference-to-video")
    && Array.isArray(specification?.video_variants) && specification.video_variants.some(item =>
      item.operation === "reference-to-video" && item.reference_role === "reference_image");
  const variants: VisualVariant[] = [];
  const collect = (spec: Row, member?: ModelOperation) => {
    const rows = spec.video_variants ?? spec.image_variants;
    if (!Array.isArray(rows)) return;
    for (const raw of rows) {
      const variant = record(raw, "visual variant");
      if (typeof variant.operation !== "string" || member && variant.operation !== member.operation) continue;
      const mode = modes.get(variant.operation);
      if (!mode) continue;
      const option = { mode, variant, ...(member ? { member } : {}) };
      variants.push(option);
      if (referencesOnImageRoute && member?.operation === "image-to-video" && variant.reference_role === "reference_image") {
        variants.push({ ...option, mode: "references" });
      }
    }
  };
  if (named.length) {
    for (const member of named) collect(member.specification, member);
  } else if (specification) collect(specification);
  return variants;
}

export function videoImageCount(request: VideoGenerationRequest): number {
  return (request.referenceImages?.length ?? 0) + (request.firstFrame ? 1 : 0) + (request.lastFrame ? 1 : 0);
}

function videoRoles(request: VideoGenerationRequest): readonly string[] {
  switch (request.mode) {
    case "text": return ["none"];
    case "frames":
      if (request.lastFrame) return [request.firstFrame ? "first_last_images" : "last_image"];
      return ["first_image", "reference_image"];
    case "edit":
    case "extend": return ["multimodal"];
    case "references": return request.referenceVideos?.length || request.referenceAudios?.length
      ? ["multimodal"] : ["multimodal", "reference_image"];
  }
}

export function videoSelection(request: VideoGenerationRequest): Selection {
  const taskType = request.mode === "edit" ? "edit" : request.mode === "extend" ? "extend" : undefined;
  return { endpoint: "videos", variant: {
    mode: request.mode,
    ...(taskType === undefined ? {} : { taskType }),
    roles: videoRoles(request),
    images: videoImageCount(request), videos: request.referenceVideos?.length ?? 0, audios: request.referenceAudios?.length ?? 0,
    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
    ...(request.aspectRatio === undefined ? {} : { aspectRatio: request.aspectRatio }),
    ...(request.outputFormat === undefined ? {} : { outputFormat: request.outputFormat }),
    ...(request.duration === undefined || request.mode === "edit" ? {} : { duration: request.duration }),
    ...(request.generateAudio === undefined ? {} : { generateAudio: request.generateAudio }),
    ...(request.watermark === undefined ? {} : { watermark: request.watermark }),
    ...(request.seed === undefined ? {} : { seed: request.seed }),
  } };
}

export function imageSelection(request: ImageGenerationRequest): Selection {
  const edit = request.mode === "edit";
  return { endpoint: edit ? "image_edits" : "images", variant: {
    mode: request.mode,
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
