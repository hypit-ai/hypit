// Pure contract validators bundled from Hypit's production readers. Only Node built-ins are required at the destination.
import { createHash } from "node:crypto";
import {
  isCapabilityId,
  isCapabilityProtocolId,
  readCapabilityDescriptor,
} from "../packages/execution/src/model.ts";
import {
  parsePackManifest,
  parsePacksIndex,
} from "../packages/application/src/node/packs/parse.ts";
import { parseShelfSnapshot } from "../packages/nle/src/session/shelf-parse.ts";
import { resolvePackComponentEntry } from "../packages/project/src/node/pack-component.ts";
import {
  assertPackId,
  isValidPackId,
  packComponentPackageName,
  parseProjectManifest,
} from "../packages/project/src/manifest.ts";
import { readNleProject } from "../packages/nle/src/project.ts";

export {
  assertPackId,
  isCapabilityId,
  isCapabilityProtocolId,
  isValidPackId,
  packComponentPackageName,
  parsePackManifest,
  parsePacksIndex,
  parseProjectManifest,
  parseShelfSnapshot,
  readCapabilityDescriptor,
  readNleProject,
  resolvePackComponentEntry,
};

export const cdnPointerFormat = "hypit.cdn-pointer.v1";
export const modelsSnapshotFormat = "hypit.models.v1";
export const packManifestFormat = "hypit.pack.v1";
export const packsIndexFormat = "hypit.packs-index.v1";
export const shelfFormat = "hypit.shelf.v1";
export const packsGrantManifestFormat = "hypit.packs-grant-manifest.v1";
export const mediaLockFormat = "hypit.media-lock.v1";
export const casBlobPrefix = "objects/blobs/";

const validChannels = new Set(["models/v1", "packs/v1", "shelf/v1"]);

export const BINARY_MEDIA_EXTENSIONS = new Set([
  ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".ts", ".m2ts", ".mts", ".mpg", ".mpeg",
  ".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".opus", ".aif", ".aiff",
  ".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif", ".bmp", ".tif", ".tiff", ".exr", ".hdr", ".ico",
  ".ttf", ".otf", ".woff", ".woff2",
  ".glb", ".gltf", ".fbx", ".usdz", ".bin",
  ".lottie", ".zip", ".tgz", ".gz", ".tar", ".pdf",
]);

export function isBinaryMediaPath(relPath) {
  const lower = String(relPath).toLowerCase();
  if (/\.part\d+$/u.test(lower)) return true;
  const slash = lower.lastIndexOf("/");
  const base = slash >= 0 ? lower.slice(slash + 1) : lower;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = base.slice(dot);
  if (ext === ".ts" && !lower.startsWith("assets/")) return false;
  return BINARY_MEDIA_EXTENSIONS.has(ext);
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function requireSha256(value, label = "SHA-256") {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`Expected a 64-character lowercase hex ${label}.`);
  }
  return value;
}

function plainObject(value, label, allowed) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an object.`);
  }
  if (allowed !== undefined) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        throw new Error(`Unexpected field "${key}" in ${label}.`);
      }
    }
  }
  return value;
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireIsoUtcTimestamp(value, label) {
  const text = nonEmptyString(value, label);
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== text) {
    throw new Error(`${label} must be a canonical ISO-8601 UTC timestamp.`);
  }
  return text;
}

function requireSafeRelativePath(value, label) {
  const text = nonEmptyString(value, label);
  if (text.startsWith("/") || text.includes("\\") || text.split("/").some(seg => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`${label} must be a clean relative path without "..".`);
  }
  return text;
}

/** Authoring-repo Git-CAS pointer validator (used strictly inside `hypit-content` Git + CI). */
export function validateCasBlobPointer(value, label = "CAS blob pointer") {
  const obj = plainObject(value, label, ["object", "sha256", "bytes"]);
  const sha256 = requireSha256(obj.sha256, `${label}.sha256`);
  if (typeof obj.bytes !== "number" || !Number.isSafeInteger(obj.bytes) || obj.bytes <= 0) {
    throw new Error(`${label}.bytes must be a positive integer.`);
  }
  const object = requireSafeRelativePath(obj.object, `${label}.object`);
  const prefix = `${casBlobPrefix}${sha256}`;
  if (!object.startsWith(prefix)) {
    throw new Error(`${label}.object must start with "${prefix}", found "${object}".`);
  }
  const ext = object.slice(prefix.length);
  if (!/^\.[a-z0-9]{1,12}$/u.test(ext)) {
    throw new Error(`${label}.object must end with a clean lowercase file extension, found "${object}".`);
  }
  return { object, sha256, bytes: obj.bytes };
}

/** Authoring-repo `media.lock.json` validator (keeps `hypit-content` Git pure-text; excluded from published Pack `.zip`). */
export function validateMediaLock(value, label = "media.lock.json") {
  const obj = plainObject(value, label, ["format", "files"]);
  if (obj.format !== mediaLockFormat) {
    throw new Error(`Unsupported ${label} format "${String(obj.format)}".`);
  }
  const rawFiles = plainObject(obj.files, `${label}.files`);
  const files = {};
  for (const relPath of Object.keys(rawFiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const clean = requireSafeRelativePath(relPath, `${label} path`);
    if (clean === "media.lock.json" || clean.startsWith("previews/")) {
      throw new Error(`${label} must not contain "${clean}".`);
    }
    files[clean] = validateCasBlobPointer(rawFiles[relPath], `${label}.files["${clean}"]`);
  }
  return { format: mediaLockFormat, files };
}

export function validateCdnPointer(value, expectedChannel) {
  const obj = plainObject(value, "CDN pointer", ["format", "channel", "revision", "snapshot", "publishedAt"]);
  if (obj.format !== cdnPointerFormat) {
    throw new Error(`Unsupported CDN pointer format "${String(obj.format)}".`);
  }
  const channel = nonEmptyString(obj.channel, "CDN pointer channel");
  if (!validChannels.has(channel)) {
    throw new Error(`Unknown CDN channel "${channel}".`);
  }
  if (expectedChannel !== undefined && channel !== expectedChannel) {
    throw new Error(`Expected CDN channel "${expectedChannel}", found "${channel}".`);
  }
  const revision = requireSha256(obj.revision, "CDN pointer revision");
  const expectedSnapshot = `snapshots/${revision}.json`;
  if (obj.snapshot !== expectedSnapshot) {
    throw new Error(`CDN pointer snapshot must be "${expectedSnapshot}", found "${String(obj.snapshot)}".`);
  }
  const publishedAt = requireIsoUtcTimestamp(obj.publishedAt, "CDN pointer publishedAt");
  return { format: cdnPointerFormat, channel, revision, snapshot: expectedSnapshot, publishedAt };
}

export function validateModelsSnapshot(value) {
  const obj = plainObject(value, "models snapshot", ["format", "defaults", "models"]);
  if (obj.format !== modelsSnapshotFormat) {
    throw new Error(`Unsupported models snapshot format "${String(obj.format)}".`);
  }
  if (!Array.isArray(obj.models) || obj.models.length === 0) {
    throw new Error("Models snapshot must contain a non-empty models array.");
  }
  const models = [];
  const byId = new Map();
  for (let i = 0; i < obj.models.length; i += 1) {
    const descriptor = readCapabilityDescriptor(obj.models[i]);
    if (byId.has(descriptor.id)) {
      throw new Error(`Duplicate model descriptor "${descriptor.id}" in models snapshot.`);
    }
    byId.set(descriptor.id, descriptor);
    models.push(descriptor);
  }
  const rawDefaults = plainObject(obj.defaults, "models snapshot defaults");
  const defaults = {};
  for (const [protocol, id] of Object.entries(rawDefaults)) {
    const model = typeof id === "string" ? byId.get(id) : undefined;
    if (!isCapabilityProtocolId(protocol) || model?.protocol !== protocol || model.status !== "active") {
      throw new Error(`Official default for "${protocol}" must name an active model of that protocol.`);
    }
    defaults[protocol] = model.id;
  }
  for (const model of models) {
    if (model.status === "active" && !Object.hasOwn(defaults, model.protocol)) {
      throw new Error(`Missing official default for active protocol "${model.protocol}".`);
    }
  }
  return { format: modelsSnapshotFormat, defaults, models };
}

export function validatePackManifest(value, baseUrl) {
  return parsePackManifest(value, baseUrl, { strict: true });
}

export function validatePacksIndexSnapshot(value, baseUrl = "https://cdn.hypit.ai/packs/v1/snapshots/validation.json") {
  return parsePacksIndex(value, baseUrl, { strict: true });
}

export function validateShelfSnapshot(value, baseUrl = "https://cdn.hypit.ai/shelf/v1/snapshots/validation.json") {
  return parseShelfSnapshot(value, baseUrl, { strict: true });
}

const FORBIDDEN_WORKER_DOM_PATTERNS = [
  { label: "document.* DOM API", pattern: /\bdocument\s*\./u },
  { label: "window.* DOM API", pattern: /\bwindow\s*\./u },
  { label: "querySelector DOM API", pattern: /\bquerySelector(?:All)?\s*\(/u },
  { label: "getComputedStyle DOM API", pattern: /\bgetComputedStyle\s*\(/u },
  { label: "getBoundingClientRect DOM API", pattern: /\bgetBoundingClientRect\s*\(/u },
  { label: "HTMLImageElement/HTMLVideoElement DOM API", pattern: /\bHTML(?:Image|Video|Canvas)Element\b/u },
];

function stripCommentsForDomCheck(code) {
  return code.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

/**
 * Strictly validate a Pack source directory's layout, manifest, SVML timeline, and component code.
 * `files` is an array of `{ relPath: string, content?: string }` (text files populate `content`).
 */
export function validatePackSources(packId, files) {
  assertPackId(packId, "Pack id");
  let sawManifest = false;
  for (const file of files) {
    const rel = file.relPath;
    if (rel === "pack.json") {
      if (typeof file.content !== "string") throw new Error(`Pack "${packId}" missing pack.json content.`);
      const manifest = validatePackManifest(JSON.parse(file.content));
      if (manifest.id !== packId) {
        throw new Error(`Pack "${packId}" pack.json declares id "${manifest.id}".`);
      }
      sawManifest = true;
    }
    if (rel === "hypit.project.json" || rel === "comments.json" || rel.startsWith(".hypit/") || rel.startsWith("exports/")) {
      throw new Error(`Pack "${packId}" contains project workspace file "${rel}" that must be stripped before publishing.`);
    }
    if (rel === "pnpm-workspace.yaml" || rel.endsWith("/pnpm-workspace.yaml")) {
      throw new Error(`Pack "${packId}" contains disallowed workspace file "${rel}".`);
    }
    if (rel.endsWith(".media.json")) {
      throw new Error(`Pack "${packId}" contains unsupported sidecar "${rel}"; assets must be bare media files.`);
    }
    if (isBinaryMediaPath(rel)) {
      throw new Error(`Pack "${packId}" contains raw binary "${rel}" in Git; ingest via media.lock.json.`);
    }
    if (rel === "timeline.svml") {
      if (typeof file.content !== "string") throw new Error(`Pack "${packId}" missing timeline.svml content.`);
      readNleProject(file.content);
    }
    if (rel.startsWith("components/") && /\.(?:[cm]?js|[cm]?ts|tsx)$/u.test(rel) && typeof file.content === "string") {
      const cleaned = stripCommentsForDomCheck(file.content);
      for (const rule of FORBIDDEN_WORKER_DOM_PATTERNS) {
        if (rule.pattern.test(cleaned)) {
          throw new Error(`Pack "${packId}" (${rel}) violates pure-Worker contract: found ${rule.label}.`);
        }
      }
    }
  }
  if (!sawManifest) {
    throw new Error(`Pack "${packId}" is missing required pack.json.`);
  }
}
