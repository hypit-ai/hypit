import {
  interpretMedia,
  resolveMedia,
  selectMediaStreams,
  verifyMediaInterpretation,
} from "../index.js";
import { assertUtcTimestamp } from "./timestamp.js";
import type {
  MediaAssetDocument,
  MediaAssetFile,
  MediaAssetFileResolver,
  MediaAssetInterpretationInput,
  MediaAssetReference,
  ProjectAssetReference,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function object(value: unknown, subject: string): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${subject} must be an object.`);
  return value as Record<string, unknown>;
}

function exactFields(value: Record<string, unknown>, allowed: readonly string[], subject: string): void {
  const fields = new Set(allowed);
  for (const name of Object.keys(value)) assert(fields.has(name), `${subject} contains unknown field ${name}.`);
}

function mediaType(value: unknown, subject: string): asserts value is string {
  assert(typeof value === "string" && /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(value),
    `${subject} is invalid.`);
}

function portablePath(value: unknown, subject: string): asserts value is string {
  assert(typeof value === "string" && value.length > 0, `${subject} must be a non-empty relative path.`);
  assert(!value.includes("\\") && !value.startsWith("/") && !/^[A-Za-z]:/u.test(value),
    `${subject} must use a portable relative path.`);
  const normalized = value.startsWith("./") ? value.slice(2) : value;
  assert(normalized.length > 0 && normalized.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
    `${subject} must not contain empty, current or parent segments.`);
}

export function verifyMediaAssetReference(value: unknown): asserts value is MediaAssetReference {
  const item = object(value, "MediaAssetReference");
  exactFields(item, ["path"], "MediaAssetReference");
  portablePath(item.path, "MediaAssetReference.path");
  assert((item.path as string).endsWith(".media.json"), "MediaAssetReference.path must name a .media.json manifest.");
}

export function verifyProjectAssetReference(value: unknown): asserts value is ProjectAssetReference {
  const item = object(value, "ProjectAssetReference");
  exactFields(item, ["path"], "ProjectAssetReference");
  portablePath(item.path, "ProjectAssetReference.path");
}

export function normalizeMediaAssetDisplayName(value: unknown): string {
  const name = typeof value === "string" ? value.trim().normalize("NFC") : "";
  assert(name.length > 0 && name.length <= 160 && !/\p{Cc}/u.test(name),
    "Media Asset display name must be 1–160 characters without control characters.");
  return name;
}

function verifyFile(value: unknown, subject: string): asserts value is MediaAssetFile {
  const item = object(value, subject);
  exactFields(item, ["path", "mediaType"], subject);
  portablePath(item.path, `${subject}.path`);
  mediaType(item.mediaType, `${subject}.mediaType`);
}

export function verifyMediaAssetDocument(value: unknown): asserts value is MediaAssetDocument {
  const document = object(value, "MediaAssetDocument");
  exactFields(document, ["format", "media"], "MediaAssetDocument");
  assert(document.format === "hypit.media-asset", "Unsupported Media Asset document format.");
  const media = object(document.media, "MediaAssetDocument.media");
  exactFields(media, ["file", "interpretation", "adoptedAt", "displayName"], "MediaAssetDocument.media");
  verifyFile(media.file, "MediaAssetDocument.media.file");
  verifyMediaInterpretation(media.interpretation);
  assertUtcTimestamp(media.adoptedAt, "MediaAssetDocument.media.adoptedAt");
  if (media.displayName !== undefined) normalizeMediaAssetDisplayName(media.displayName);
}

export function sealMediaAssetDocument(value: MediaAssetDocument): MediaAssetDocument {
  verifyMediaAssetDocument(value);
  return structuredClone(value);
}

export function parseMediaAssetDocument(text: string): MediaAssetDocument {
  return sealMediaAssetDocument(JSON.parse(text) as MediaAssetDocument);
}

export function serializeMediaAssetDocument(value: MediaAssetDocument): string {
  verifyMediaAssetDocument(value);
  return `${JSON.stringify(value, undefined, 2)}\n`;
}

export function createMediaAssetDocument(media: MediaAssetDocument["media"]): MediaAssetDocument {
  return sealMediaAssetDocument({
    format: "hypit.media-asset",
    media,
  });
}

export function createMediaAssetDocumentFromInspection(input: MediaAssetInterpretationInput): MediaAssetDocument {
  const selection = selectMediaStreams(input.inspection, input.selection);
  return createMediaAssetDocument({
    file: input.file,
    interpretation: interpretMedia({ mediaType: input.file.mediaType, inspection: input.inspection, selection }),
    adoptedAt: input.adoptedAt,
  });
}

async function resolveFile(
  file: MediaAssetFile,
  resolver: MediaAssetFileResolver,
  resolution: Parameters<MediaAssetFileResolver>[1],
) {
  const resource = await resolver(structuredClone(file), resolution);
  assert(typeof resource.address === "string" && resource.address.length > 0, `${resolution.kind} resource address is empty.`);
  assert(resource.mediaType === file.mediaType,
    `${resolution.kind} file ${file.path} resolved as ${resource.mediaType}, expected ${file.mediaType}.`);
  return structuredClone(resource);
}

export async function resolveMediaAssetMedia(value: MediaAssetDocument, resolver: MediaAssetFileResolver) {
  const document = sealMediaAssetDocument(value);
  const resource = await resolveFile(document.media.file, resolver, { kind: "media" });
  return resolveMedia(resource, document.media.interpretation);
}
