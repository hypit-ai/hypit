import type { GenerationRequest, GenerationRequestDraft } from "@hypit/generation";
import type { BlobRef } from "@hypit/hypit/protocol";

const ALLOWED_MEDIA_TYPES = {
  image: [
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/bmp",
    "image/webp",
    "image/heic",
    "image/heif",
    "image/tiff",
    "image/gif",
  ],
  video: ["video/mp4", "video/quicktime"],
  audio: ["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/mpeg", "audio/mp3"],
} as const;

const MAX_MB = {
  image: 30,
  video: 200,
  audio: 15,
} as const;

export function validateHappyWanMedia(artifact: BlobRef): void {
  const mediaType = artifact.mediaType.toLowerCase();
  const role = mediaType.split("/")[0] as keyof typeof ALLOWED_MEDIA_TYPES;
  const allowed = ALLOWED_MEDIA_TYPES[role];
  if (allowed === undefined) {
    throw new Error(`HappyWan does not support media type ${artifact.mediaType}`);
  }
  const limitMb = MAX_MB[role];
  if (artifact.size > limitMb * 1024 * 1024) {
    throw new Error(`HappyWan ${role} media must be ${limitMb} MB or smaller`);
  }
  if (!(allowed as readonly string[]).includes(mediaType)) {
    throw new Error(`HappyWan ${role} must use ${allowed.join(", ")}`);
  }
}

export function validateHappyWanInputs(request: GenerationRequestDraft): void {
  const ports = request.ports;
  const prompt = ports.prompt?.[0];
  if (typeof prompt === "string" && prompt.trim().length === 0) {
    throw new Error("HappyWan prompt must contain non-whitespace text");
  }
  for (const name of ["firstFrame", "lastFrame", "referenceImage", "referenceVideo", "referenceAudio"]) {
    for (const value of ports[name] ?? []) {
      if (typeof value === "object") validateHappyWanMedia(value.artifact);
    }
  }
  const taskType = ports.referenceTaskType?.[0];
  const aspectRatio = ports.aspectRatio?.[0];
  const duration = ports.duration?.[0];
  if (taskType === "edit") {
    if (aspectRatio !== undefined && aspectRatio !== "adaptive") {
      throw new Error("HappyWan referenceTaskType=edit requires aspectRatio=adaptive");
    }
    if (duration !== undefined && duration !== -1) {
      throw new Error("HappyWan referenceTaskType=edit requires duration=-1");
    }
  }
  if (taskType === "extend") {
    if (aspectRatio !== undefined && aspectRatio !== "adaptive") {
      throw new Error("HappyWan referenceTaskType=extend requires aspectRatio=adaptive");
    }
  }
}

export function validateHappyWanRequest(request: GenerationRequest): void {
  validateHappyWanInputs(request);
  const ports = request.ports;
  const hasPrompt = (ports.prompt?.length ?? 0) > 0;
  const hasFirst = (ports.firstFrame?.length ?? 0) > 0;
  const hasLast = (ports.lastFrame?.length ?? 0) > 0;
  const hasRefImage = (ports.referenceImage?.length ?? 0) > 0;
  const hasRefVideo = (ports.referenceVideo?.length ?? 0) > 0;
  const hasRefAudio = (ports.referenceAudio?.length ?? 0) > 0;
  const hasFrames = hasFirst || hasLast;
  const hasRefs = hasRefImage || hasRefVideo || hasRefAudio;

  if (!hasPrompt && !hasFrames && !hasRefs) {
    throw new Error("HappyWan requires a prompt or at least one media input");
  }

  const taskType = ports.referenceTaskType?.[0];
  if (taskType !== undefined && taskType !== "auto") {
    if (!hasRefs) {
      throw new Error(`HappyWan referenceTaskType=${String(taskType)} requires reference media; T2V and I2V must use auto`);
    }
    if ((taskType === "edit" || taskType === "extend") && !hasRefVideo) {
      throw new Error(`HappyWan referenceTaskType=${String(taskType)} requires at least one referenceVideo`);
    }
  }
}
