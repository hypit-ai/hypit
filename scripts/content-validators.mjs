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
import { createNleStudioPackageBridge } from "../packages/nle/src/session/packages.ts";
import { resolvePackComponentEntry } from "../packages/application/src/node/packs/pack-component.ts";
import {
  assertPackId,
  assertRemotePackId,
  corePackId,
  isLocalOnlyPackId,
  isValidPackId,
  isValidRemotePackId,
  maxPackIdLength,
  packComponentPackageName,
  parsePackId,
  parsePackPackageName,
  reservedPackNamespaces,
} from "../packages/application/src/packs.ts";
import { createProjectPackageEnvironment } from "../packages/project/src/package-environment.ts";
import {
  createProjectManifest,
  parseProjectManifest,
} from "../packages/project/src/manifest.ts";
import { readNleProject } from "../packages/nle/src/project.ts";
import { collectNleProjectPackageSymbols } from "../packages/nle/src/references.ts";
import { classifyProjectAssetFile } from "../packages/media/src/media-types.ts";
import { corePackOfferingRuntimes } from "virtual:core-pack-offering-runtimes";

export {
  assertPackId,
  assertRemotePackId,
  classifyProjectAssetFile,
  collectNleProjectPackageSymbols,
  corePackId,
  corePackOfferingRuntimes,
  createNleStudioPackageBridge,
  createProjectPackageEnvironment,
  isCapabilityId,
  isCapabilityProtocolId,
  isLocalOnlyPackId,
  isValidPackId,
  isValidRemotePackId,
  maxPackIdLength,
  packComponentPackageName,
  parsePackId,
  parsePackManifest,
  parsePackPackageName,
  parsePacksIndex,
  parseProjectManifest,
  parseShelfSnapshot,
  readCapabilityDescriptor,
  readNleProject,
  reservedPackNamespaces,
  resolvePackComponentEntry,
};

export const cdnPointerFormat = "hypit.cdn-pointer.v1";
export const modelsSnapshotFormat = "hypit.models.v1";
export const packManifestFormat = "hypit.pack.v1";
export const packsRegistryFormat = "hypit.packs-registry.v1";
export const packsIndexFormat = "hypit.packs-index.v1";
export const packsGrantManifestFormat = "hypit.packs-grant-manifest.v1";
export const shelfFormat = "hypit.shelf.v1";
export const discoverCatalogFormat = "hypit.discover-catalog.v1";
export const mediaLockFormat = "hypit.media-lock.v1";

export const sourceBlobPrefix = "source-blobs/";
export const publicBlobPrefix = "public/blobs/";
export const protectedPackPrefix = "protected/packs/";

const validChannels = new Set(["models/v1", "packs/v1", "shelf/v1"]);
const validEntitlements = new Set(["free", "login", "claim", "pro"]);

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

function requireLocalizedText(value, label) {
  if (typeof value === "string") {
    return nonEmptyString(value, label);
  }
  const obj = plainObject(value, label);
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    throw new Error(`${label} must include at least one locale entry.`);
  }
  const out = {};
  for (const [locale, text] of entries) {
    out[nonEmptyString(locale, `${label} locale`)] = nonEmptyString(text, `${label}.${locale}`);
  }
  return out;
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

function requireEntitlement(value, label) {
  const text = nonEmptyString(value, label);
  if (!validEntitlements.has(text)) {
    throw new Error(`${label} must be one of free, login, claim, pro (got "${text}").`);
  }
  return text;
}

/** Validate a private CI source-blob pointer (`source-blobs/<sha256>.<ext>`). */
export function validateSourceBlobPointer(value, label = "source blob pointer") {
  const obj = plainObject(value, label, ["object", "sha256", "bytes"]);
  const sha256 = requireSha256(obj.sha256, `${label}.sha256`);
  if (typeof obj.bytes !== "number" || !Number.isSafeInteger(obj.bytes) || obj.bytes <= 0) {
    throw new Error(`${label}.bytes must be a positive integer.`);
  }
  const object = requireSafeRelativePath(obj.object, `${label}.object`);
  const prefix = `${sourceBlobPrefix}${sha256}`;
  if (!object.startsWith(prefix)) {
    throw new Error(`${label}.object must start with "${prefix}", found "${object}".`);
  }
  const ext = object.slice(prefix.length);
  if (!/^\.[a-z0-9]{1,12}$/u.test(ext)) {
    throw new Error(`${label}.object must end with a clean lowercase file extension, found "${object}".`);
  }
  return { object, sha256, bytes: obj.bytes };
}

/**
 * Validate a public display preview media path (`public/blobs/<sha256>.<ext>`).
 * Accepts bucket-relative (`public/blobs/...`), root-relative (`/public/blobs/...`),
 * snapshot-relative (`../../../public/blobs/...`), or full HTTP(S) CDN URLs ending in `/public/blobs/<sha256>.<ext>`.
 */
export function validatePublicBlobPath(value, label = "public blob path") {
  const raw = nonEmptyString(value, label);
  let normalized = raw;
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`${label} is not a valid URL: "${raw}".`);
    }
    normalized = parsed.pathname.replace(/^\/+/u, "");
  } else {
    normalized = raw.replace(/^(?:\/|\.\.\/\.\.\/\.\.\/)/u, "");
  }
  const match = /^public\/blobs\/([0-9a-f]{64})(\.[a-z0-9]{1,12})$/u.exec(normalized);
  if (match === null) {
    throw new Error(`${label} must reference "${publicBlobPrefix}<sha256>.<ext>", found "${raw}".`);
  }
  return {
    object: `${publicBlobPrefix}${match[1]}${match[2]}`,
    sha256: match[1],
    ext: match[2],
  };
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
    if (
      clean === "media.lock.json"
      || clean === "hypit.project.json"
      || clean === "comments.json"
      || clean === "assets/library.json"
      || clean.endsWith(".media.json")
      || clean.startsWith("previews/")
      || clean.startsWith(".hypit/")
      || clean.startsWith("exports/")
    ) {
      throw new Error(`${label} must not contain "${clean}".`);
    }
    files[clean] = validateSourceBlobPointer(rawFiles[relPath], `${label}.files["${clean}"]`);
  }
  return { format: mediaLockFormat, files };
}

/** Authoring-repo `packs/registry.json` validator (`hypit.packs-registry.v1`). */
export function validatePacksRegistry(value, label = "packs/registry.json") {
  const obj = plainObject(value, label, ["format", "packs"]);
  if (obj.format !== packsRegistryFormat) {
    throw new Error(`Unsupported ${label} format "${String(obj.format)}".`);
  }
  const rawPacks = plainObject(obj.packs, `${label}.packs`);
  const packs = {};
  for (const packId of Object.keys(rawPacks).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    assertRemotePackId(packId, `${label}.packs["${packId}"]`);
    const entry = plainObject(rawPacks[packId], `${label}.packs["${packId}"]`, ["entitlement"]);
    packs[packId] = {
      entitlement: requireEntitlement(entry.entitlement, `${label}.packs["${packId}"].entitlement`),
    };
  }
  return { format: packsRegistryFormat, packs };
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

/**
 * Strictly validate a private `manifests/packs/<rev>.json` grant manifest (`hypit.packs-grant-manifest.v1`).
 * When `options.expectedIndex` is supplied, enforces 1:1 parity against the public `packs/v1` snapshot.
 */
export function validatePacksGrantManifest(value, options = {}) {
  const label = "packs grant manifest";
  const obj = plainObject(value, label, ["format", "revision", "packs"]);
  if (obj.format !== packsGrantManifestFormat) {
    throw new Error(`Unsupported ${label} format "${String(obj.format)}".`);
  }
  const revision = requireSha256(obj.revision, `${label}.revision`);
  if (options.expectedRevision !== undefined && revision !== options.expectedRevision) {
    throw new Error(`${label}.revision mismatch: expected ${options.expectedRevision}, got ${revision}.`);
  }
  const rawPacks = plainObject(obj.packs, `${label}.packs`);
  const packs = {};
  for (const packId of Object.keys(rawPacks).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    assertRemotePackId(packId, `${label}.packs["${packId}"]`);
    const entry = plainObject(rawPacks[packId], `${label}.packs["${packId}"]`, ["entitlement", "object", "sha256", "bytes"]);
    const entitlement = requireEntitlement(entry.entitlement, `${label}.packs["${packId}"].entitlement`);
    const object = requireSafeRelativePath(entry.object, `${label}.packs["${packId}"].object`);
    const expectedPrefix = `${protectedPackPrefix}${packId}/`;
    if (!object.startsWith(expectedPrefix) || !/^[0-9a-f]{12}\.zip$/u.test(object.slice(expectedPrefix.length))) {
      throw new Error(
        `${label}.packs["${packId}"].object must match "${expectedPrefix}<12-hex>.zip", found "${object}".`,
      );
    }
    const sha256 = requireSha256(entry.sha256, `${label}.packs["${packId}"].sha256`);
    if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
      throw new Error(`${label}.packs["${packId}"].bytes must be a positive integer.`);
    }
    packs[packId] = { entitlement, object, sha256, bytes: entry.bytes };
  }

  if (options.expectedIndex !== undefined) {
    const index = options.expectedIndex;
    const indexById = new Map(index.packs.map(p => [p.id, p]));
    const manifestIds = new Set(Object.keys(packs));
    for (const [id, idxEntry] of indexById) {
      const mEntry = packs[id];
      if (mEntry === undefined) {
        throw new Error(`${label} is missing Pack "${id}" present in packs/v1 index.`);
      }
      if (mEntry.entitlement !== idxEntry.entitlement) {
        throw new Error(`${label} entitlement mismatch for "${id}": ${mEntry.entitlement} vs ${idxEntry.entitlement}.`);
      }
      if (mEntry.bytes !== idxEntry.bytes) {
        throw new Error(`${label} bytes mismatch for "${id}": ${mEntry.bytes} vs ${idxEntry.bytes}.`);
      }
      if (idxEntry.sha256 !== undefined && mEntry.sha256 !== idxEntry.sha256) {
        throw new Error(`${label} sha256 mismatch for "${id}": ${mEntry.sha256} vs ${idxEntry.sha256}.`);
      }
    }
    for (const id of manifestIds) {
      if (!indexById.has(id)) {
        throw new Error(`${label} contains extra Pack "${id}" absent from packs/v1 index.`);
      }
    }
  }

  return { format: packsGrantManifestFormat, revision, packs };
}

function validateDiscoverMediaCover(raw, label, requirePublicBlobPaths) {
  const obj = plainObject(raw, label, ["aspect", "focus", "poster", "preview"]);
  const aspect = nonEmptyString(obj.aspect, `${label}.aspect`);
  if (!/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(aspect)) {
    throw new Error(`${label}.aspect must be "<w>:<h>", found "${aspect}".`);
  }
  const focus = obj.focus === undefined ? undefined : nonEmptyString(obj.focus, `${label}.focus`);
  const poster = nonEmptyString(obj.poster, `${label}.poster`);
  const preview = obj.preview === undefined ? undefined : nonEmptyString(obj.preview, `${label}.preview`);
  if (requirePublicBlobPaths) {
    validatePublicBlobPath(poster, `${label}.poster`);
    if (preview !== undefined) validatePublicBlobPath(preview, `${label}.preview`);
  }
  return {
    aspect,
    ...(focus === undefined ? {} : { focus }),
    poster,
    ...(preview === undefined ? {} : { preview }),
  };
}

/**
 * Strictly validate a `discover/catalog.json` snapshot (`hypit.discover-catalog.v1`).
 * Checks section/tag ownership, featured IDs, optional Pack bindings (`cards[].packId` & `collections[].packIds`),
 * and public display blob paths.
 */
export function validateDiscoverCatalog(value, options = {}) {
  const label = "Discover catalog";
  const requirePublicBlobPaths = options.requirePublicBlobPaths !== false;
  const knownPackIds = options.knownPackIds === undefined ? undefined : new Set(options.knownPackIds);
  const obj = plainObject(value, label, ["format", "sections", "collections", "cards"]);
  if (obj.format !== discoverCatalogFormat) {
    throw new Error(`Unsupported ${label} format "${String(obj.format)}".`);
  }
  if (!Array.isArray(obj.sections) || obj.sections.length === 0) {
    throw new Error(`${label}.sections must be a non-empty array.`);
  }
  if (!Array.isArray(obj.cards)) {
    throw new Error(`${label}.cards must be an array.`);
  }

  const sectionsById = new Map();
  const sections = [];
  for (let i = 0; i < obj.sections.length; i += 1) {
    const sec = plainObject(obj.sections[i], `${label}.sections[${i}]`, ["id", "label", "tags", "featured", "collapsedRows"]);
    const id = nonEmptyString(sec.id, `${label}.sections[${i}].id`);
    if (sectionsById.has(id)) throw new Error(`${label} repeats section id "${id}".`);
    const secLabel = requireLocalizedText(sec.label, `${label}.sections["${id}"].label`);
    if (!Array.isArray(sec.tags)) throw new Error(`${label}.sections["${id}"].tags must be an array.`);
    const tagIds = new Set();
    const tags = [];
    for (let j = 0; j < sec.tags.length; j += 1) {
      const t = plainObject(sec.tags[j], `${label}.sections["${id}"].tags[${j}]`, ["id", "label"]);
      const tagId = nonEmptyString(t.id, `${label}.sections["${id}"].tags[${j}].id`);
      if (tagIds.has(tagId)) throw new Error(`${label}.sections["${id}"] repeats tag "${tagId}".`);
      tagIds.add(tagId);
      tags.push({ id: tagId, label: requireLocalizedText(t.label, `${label}.sections["${id}"].tags["${tagId}"].label`) });
    }
    const featured = sec.featured === undefined ? undefined : (() => {
      if (!Array.isArray(sec.featured)) throw new Error(`${label}.sections["${id}"].featured must be an array.`);
      return sec.featured.map((entry, idx) => nonEmptyString(entry, `${label}.sections["${id}"].featured[${idx}]`));
    })();
    const collapsedRows = sec.collapsedRows === undefined ? undefined : (() => {
      if (typeof sec.collapsedRows !== "number" || !Number.isSafeInteger(sec.collapsedRows) || sec.collapsedRows <= 0) {
        throw new Error(`${label}.sections["${id}"].collapsedRows must be a positive integer.`);
      }
      return sec.collapsedRows;
    })();
    const parsedSection = {
      id,
      label: secLabel,
      tags,
      ...(featured === undefined ? {} : { featured }),
      ...(collapsedRows === undefined ? {} : { collapsedRows }),
    };
    sectionsById.set(id, { section: parsedSection, tagIds, cardIds: new Set() });
    sections.push(parsedSection);
  }

  const cardsById = new Map();
  const cards = [];
  for (let i = 0; i < obj.cards.length; i += 1) {
    const raw = plainObject(obj.cards[i], `${label}.cards[${i}]`, [
      "id", "packId", "section", "tag", "title", "summary", "badge", "cover", "video", "action",
    ]);
    const id = nonEmptyString(raw.id, `${label}.cards[${i}].id`);
    if (cardsById.has(id)) throw new Error(`${label} repeats card id "${id}".`);
    const sectionId = nonEmptyString(raw.section, `${label}.cards["${id}"].section`);
    const secMeta = sectionsById.get(sectionId);
    if (secMeta === undefined) {
      throw new Error(`${label}.cards["${id}"] references unknown section "${sectionId}".`);
    }
    const tagId = nonEmptyString(raw.tag, `${label}.cards["${id}"].tag`);
    if (!secMeta.tagIds.has(tagId)) {
      throw new Error(`${label}.cards["${id}"] references unknown tag "${tagId}" in section "${sectionId}".`);
    }
    let packId;
    if (raw.packId !== undefined) {
      assertRemotePackId(raw.packId, `${label}.cards["${id}"].packId`);
      packId = raw.packId;
      if (knownPackIds !== undefined && !knownPackIds.has(packId)) {
        throw new Error(`${label}.cards["${id}"].packId "${packId}" does not exist in packs/v1.`);
      }
    }
    const title = requireLocalizedText(raw.title, `${label}.cards["${id}"].title`);
    const summary = raw.summary === undefined ? undefined : requireLocalizedText(raw.summary, `${label}.cards["${id}"].summary`);
    const badge = raw.badge === undefined ? undefined : nonEmptyString(raw.badge, `${label}.cards["${id}"].badge`);
    const cover = validateDiscoverMediaCover(raw.cover, `${label}.cards["${id}"].cover`, requirePublicBlobPaths);
    let video;
    if (raw.video !== undefined) {
      const vObj = plainObject(raw.video, `${label}.cards["${id}"].video`, ["src", "aspect"]);
      const src = nonEmptyString(vObj.src, `${label}.cards["${id}"].video.src`);
      const aspect = nonEmptyString(vObj.aspect, `${label}.cards["${id}"].video.aspect`);
      if (!/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/u.test(aspect)) {
        throw new Error(`${label}.cards["${id}"].video.aspect must be "<w>:<h>", found "${aspect}".`);
      }
      if (requirePublicBlobPaths) validatePublicBlobPath(src, `${label}.cards["${id}"].video.src`);
      video = { src, aspect };
    }
    let action;
    if (raw.action !== undefined) {
      const aObj = plainObject(raw.action, `${label}.cards["${id}"].action`, ["type", "prompt", "url", "name", "mode"]);
      const type = nonEmptyString(aObj.type, `${label}.cards["${id}"].action.type`);
      if (type !== "recreate" && type !== "openExternal" && type !== "createProject") {
        throw new Error(`${label}.cards["${id}"].action.type must be recreate, openExternal, or createProject.`);
      }
      const prompt = aObj.prompt === undefined ? undefined : requireLocalizedText(aObj.prompt, `${label}.cards["${id}"].action.prompt`);
      const url = aObj.url === undefined ? undefined : nonEmptyString(aObj.url, `${label}.cards["${id}"].action.url`);
      const name = aObj.name === undefined ? undefined : requireLocalizedText(aObj.name, `${label}.cards["${id}"].action.name`);
      const mode = aObj.mode === undefined ? undefined : nonEmptyString(aObj.mode, `${label}.cards["${id}"].action.mode`);
      if (type === "openExternal" && url === undefined) {
        throw new Error(`${label}.cards["${id}"].action.url is required for openExternal.`);
      }
      if (mode !== undefined && mode !== "canvas" && mode !== "timeline" && mode !== "comments") {
        throw new Error(`${label}.cards["${id}"].action.mode must be canvas, timeline, or comments.`);
      }
      action = {
        type,
        ...(prompt === undefined ? {} : { prompt }),
        ...(url === undefined ? {} : { url }),
        ...(name === undefined ? {} : { name }),
        ...(mode === undefined ? {} : { mode }),
      };
    }

    const parsedCard = {
      id,
      ...(packId === undefined ? {} : { packId }),
      section: sectionId,
      tag: tagId,
      title,
      ...(summary === undefined ? {} : { summary }),
      ...(badge === undefined ? {} : { badge }),
      cover,
      ...(video === undefined ? {} : { video }),
      ...(action === undefined ? {} : { action }),
    };
    cardsById.set(id, parsedCard);
    secMeta.cardIds.add(id);
    cards.push(parsedCard);
  }

  for (const { section, cardIds } of sectionsById.values()) {
    for (const featuredId of section.featured ?? []) {
      if (!cardIds.has(featuredId)) {
        throw new Error(`${label}.sections["${section.id}"].featured references card "${featuredId}" not present in that section.`);
      }
    }
  }

  let collections;
  if (obj.collections !== undefined) {
    if (!Array.isArray(obj.collections)) {
      throw new Error(`${label}.collections must be an array.`);
    }
    const seenCollections = new Set();
    collections = [];
    for (let i = 0; i < obj.collections.length; i += 1) {
      const col = plainObject(obj.collections[i], `${label}.collections[${i}]`, [
        "id", "section", "title", "summary", "packIds", "cover",
      ]);
      const id = nonEmptyString(col.id, `${label}.collections[${i}].id`);
      if (seenCollections.has(id)) throw new Error(`${label} repeats collection id "${id}".`);
      seenCollections.add(id);
      const sectionId = nonEmptyString(col.section, `${label}.collections["${id}"].section`);
      if (!sectionsById.has(sectionId)) {
        throw new Error(`${label}.collections["${id}"] references unknown section "${sectionId}".`);
      }
      const title = requireLocalizedText(col.title, `${label}.collections["${id}"].title`);
      const summary = col.summary === undefined ? undefined : requireLocalizedText(col.summary, `${label}.collections["${id}"].summary`);
      if (!Array.isArray(col.packIds) || col.packIds.length === 0) {
        throw new Error(`${label}.collections["${id}"].packIds must be a non-empty array.`);
      }
      const seenPackIds = new Set();
      const packIds = [];
      for (let j = 0; j < col.packIds.length; j += 1) {
        const pid = col.packIds[j];
        assertRemotePackId(pid, `${label}.collections["${id}"].packIds[${j}]`);
        if (seenPackIds.has(pid)) throw new Error(`${label}.collections["${id}"] repeats packId "${pid}".`);
        if (knownPackIds !== undefined && !knownPackIds.has(pid)) {
          throw new Error(`${label}.collections["${id}"] references unknown packId "${pid}".`);
        }
        seenPackIds.add(pid);
        packIds.push(pid);
      }
      const cover = col.cover === undefined
        ? undefined
        : validateDiscoverMediaCover(col.cover, `${label}.collections["${id}"].cover`, requirePublicBlobPaths);
      collections.push({
        id,
        section: sectionId,
        title,
        ...(summary === undefined ? {} : { summary }),
        packIds,
        ...(cover === undefined ? {} : { cover }),
      });
    }
  }

  return {
    format: discoverCatalogFormat,
    sections,
    ...(collections === undefined ? {} : { collections }),
    cards,
  };
}

/**
 * Extract static Shelf `runtime` metadata and declared `<asset-input>` slots from any loaded `HypitPackageModule`.
 * Used by `hypit-content` CI to generate and cross-check `shelf/v1` without hand-writing `runtime`.
 */
export function extractPackageOfferingRuntimes(pkgModule) {
  const env = createProjectPackageEnvironment(createProjectManifest({ name: "Hypit Validator" }), [pkgModule]);
  const bridge = createNleStudioPackageBridge(env);
  const offerings = {};

  for (const entry of bridge.components) {
    offerings[entry.id] = {
      kind: "component",
      runtime: {
        kind: "component",
        timeline: entry.timeline,
        defaultDuration: structuredClone(entry.value.duration),
      },
      declaredAssetSlots: structuredClone(bridge.authoring.declaredAssetSlots("component", entry.value.component)),
    };
  }
  for (const entry of bridge.processes) {
    offerings[entry.id] = {
      kind: "process",
      runtime: {
        kind: "process",
        medium: entry.value.medium,
        scopes: [...entry.value.scopes],
        temporal: entry.value.temporal,
        ...(entry.value.timing === undefined ? {} : { edgeTimed: true }),
        ...(entry.value.duration === undefined ? {} : { defaultDuration: structuredClone(entry.value.duration) }),
      },
      declaredAssetSlots: structuredClone(bridge.authoring.declaredAssetSlots("operator", entry.value.operator)),
    };
  }
  for (const entry of bridge.transitions) {
    offerings[entry.id] = {
      kind: "transition",
      runtime: {
        kind: "transition",
        defaultDuration: structuredClone(entry.value.duration),
      },
      declaredAssetSlots: structuredClone(bridge.authoring.declaredAssetSlots("transition", entry.value.operator)),
    };
  }
  return offerings;
}

function matchesDeclaredAssetSlot(slotName, declaredSlots) {
  if (!Array.isArray(declaredSlots) || declaredSlots.length === 0) return false;
  for (const decl of declaredSlots) {
    if (decl.slot === slotName) return true;
    // Allow multi-slot font fallbacks (e.g. `style.font.1` for `style.font`).
    if (decl.kinds.includes("font") && slotName.startsWith(`${decl.slot}.`) && /^\d+$/u.test(slotName.slice(decl.slot.length + 1))) {
      return true;
    }
  }
  return false;
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a).filter(k => a[k] !== undefined);
  const keysB = Object.keys(b).filter(k => b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function sameRuntime(actual, expected) {
  return deepEqual(actual, expected);
}

/**
 * Cross-check a parsed or raw `shelf/v1` snapshot against `packs/v1`, Pack `assets/` inventories,
 * static offering `runtime` metadata, declared subcategories, and public display blob paths.
 */
export function validateShelfCrossReferences(rawOrSnapshot, options = {}) {
  const snapshot = validateShelfSnapshot(rawOrSnapshot, options.baseUrl);
  const requirePublicBlobPaths = options.requirePublicBlobPaths !== false;
  const knownPackIds = options.knownPackIds === undefined
    ? undefined
    : new Set([corePackId, ...options.knownPackIds]);
  const packAssetsByPackId = options.packAssetsByPackId;
  const offeringsByPackage = new Map(Object.entries(corePackOfferingRuntimes));
  if (options.offeringsByPackage !== undefined) {
    const entries = options.offeringsByPackage instanceof Map
      ? options.offeringsByPackage.entries()
      : Object.entries(options.offeringsByPackage);
    for (const [pkg, map] of entries) {
      offeringsByPackage.set(pkg, map);
    }
  }

  const declaredSubcatsByCategory = new Map();
  for (const [category, list] of Object.entries(snapshot.subcategories)) {
    declaredSubcatsByCategory.set(category, new Set((list ?? []).map(s => s.id)));
  }

  for (const card of snapshot.cards) {
    if (knownPackIds !== undefined && !knownPackIds.has(card.packId)) {
      throw new Error(`Shelf card "${card.id}" references unknown Pack "${card.packId}".`);
    }
    if (card.subcategories !== undefined) {
      const allowed = declaredSubcatsByCategory.get(card.category);
      for (const sub of card.subcategories) {
        if (!allowed?.has(sub)) {
          throw new Error(`Shelf card "${card.id}" references undeclared subcategory "${sub}" in category "${card.category}".`);
        }
      }
    }

    if (card.kind === "asset") {
      const packAssets = packAssetsByPackId?.get(card.packId);
      if (packAssets !== undefined && !packAssets.has(card.asset)) {
        throw new Error(`Shelf asset card "${card.id}" references missing asset "${card.asset}" in Pack "${card.packId}".`);
      }
      if (card.assetKind !== "audio" && requirePublicBlobPaths && card.preview !== undefined) {
        if (card.preview.poster !== undefined) validatePublicBlobPath(card.preview.poster, `Shelf card "${card.id}".preview.poster`);
        if (card.preview.motion !== undefined) validatePublicBlobPath(card.preview.motion, `Shelf card "${card.id}".preview.motion`);
      }
      continue;
    }

    if (requirePublicBlobPaths && card.preview !== undefined) {
      if (card.preview.poster !== undefined) validatePublicBlobPath(card.preview.poster, `Shelf card "${card.id}".preview.poster`);
      if (card.preview.motion !== undefined) validatePublicBlobPath(card.preview.motion, `Shelf card "${card.id}".preview.motion`);
    }

    const pkgOfferings = offeringsByPackage.get(card.package);
    if (pkgOfferings !== undefined) {
      const offering = pkgOfferings[card.offering];
      if (offering === undefined) {
        throw new Error(`Shelf card "${card.id}" references unknown offering "${card.offering}" on "${card.package}".`);
      }
      if (offering.kind !== card.kind) {
        throw new Error(`Shelf card "${card.id}" declares kind "${card.kind}" but "${card.package}#${card.offering}" is "${offering.kind}".`);
      }
      if (!sameRuntime(card.runtime, offering.runtime)) {
        throw new Error(
          `Shelf card "${card.id}" runtime metadata drifted from "${card.package}#${card.offering}".`,
        );
      }
      if (card.overrides?.assets !== undefined) {
        const packAssets = packAssetsByPackId?.get(card.packId);
        for (const [slot, relAsset] of Object.entries(card.overrides.assets)) {
          if (!matchesDeclaredAssetSlot(slot, offering.declaredAssetSlots)) {
            throw new Error(`Shelf card "${card.id}".overrides.assets references undeclared slot "${slot}" on "${card.package}#${card.offering}".`);
          }
          if (packAssets !== undefined && !packAssets.has(relAsset)) {
            throw new Error(`Shelf card "${card.id}".overrides.assets.${slot} references missing asset "${relAsset}" in Pack "${card.packId}".`);
          }
        }
      }
    } else if (card.overrides?.assets !== undefined && packAssetsByPackId?.has(card.packId)) {
      const packAssets = packAssetsByPackId.get(card.packId);
      for (const [slot, relAsset] of Object.entries(card.overrides.assets)) {
        if (!packAssets.has(relAsset)) {
          throw new Error(`Shelf card "${card.id}".overrides.assets.${slot} references missing asset "${relAsset}" in Pack "${card.packId}".`);
        }
      }
    }
  }

  return snapshot;
}

const FORBIDDEN_WORKER_DOM_PATTERNS = [
  { label: "document.* DOM API", pattern: /\bdocument\s*\./u },
  { label: "window.* DOM API", pattern: /\bwindow\s*\./u },
  { label: "querySelector DOM API", pattern: /\bquerySelector(?:All)?\s*\(/u },
  { label: "getComputedStyle DOM API", pattern: /\bgetComputedStyle\s*\(/u },
  { label: "getBoundingClientRect DOM API", pattern: /\bgetBoundingClientRect\s*\(/u },
  { label: "HTMLImageElement/HTMLVideoElement DOM API", pattern: /\bHTML(?:Image|Video|Canvas)Element\b/u },
];

function stripCommentsForStaticCheck(code) {
  return code.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

function collectStaticDefaultAssets(code) {
  const cleaned = stripCommentsForStaticCheck(code);
  const found = [];
  for (const match of cleaned.matchAll(/\bdefaultAsset\s*:\s*["'`]([^"'`\r\n]+)["'`](?!\s*\+)/gu)) {
    const candidate = match[1].trim();
    if (!candidate.includes("${")) found.push(candidate);
  }
  for (const match of cleaned.matchAll(/\bdefaultAssets\s*:\s*\[([^\]]*)\]/gu)) {
    for (const item of match[1].matchAll(/["'`]([^"'`\r\n]+)["'`](?!\s*\+)/gu)) {
      const candidate = item[1].trim();
      if (!candidate.includes("${")) found.push(candidate);
    }
  }
  return found;
}

/**
 * Strictly validate a Pack source directory's layout, manifest, `media.lock.json`, SVML timeline,
 * component pure-Worker contract, and static `defaultAsset` / `defaultAssets` closure.
 * `files` is an array of `{ relPath: string, content?: string }` (text files populate `content`).
 */
export function validatePackSources(packId, files, options = {}) {
  if (options.allowLocalNamespace === true) {
    assertPackId(packId, "Pack id");
  } else {
    assertRemotePackId(packId, "Pack id");
  }
  let sawManifest = false;
  let manifest;
  let mediaLock;
  const assetRelPaths = new Set();
  const componentFiles = [];

  for (const file of files) {
    const rel = file.relPath;
    if (rel === "pack.json") {
      if (typeof file.content !== "string") throw new Error(`Pack "${packId}" missing pack.json content.`);
      manifest = validatePackManifest(JSON.parse(file.content));
      if (manifest.id !== packId) {
        throw new Error(`Pack "${packId}" pack.json declares id "${manifest.id}".`);
      }
      sawManifest = true;
    }
    if (rel === "media.lock.json") {
      if (typeof file.content !== "string") throw new Error(`Pack "${packId}" missing media.lock.json content.`);
      mediaLock = validateMediaLock(JSON.parse(file.content), `Pack "${packId}" media.lock.json`);
      for (const lockRel of Object.keys(mediaLock.files)) {
        if (lockRel.startsWith("assets/")) {
          assetRelPaths.add(lockRel.slice("assets/".length));
        }
      }
    }
    if (
      rel === "hypit.project.json"
      || rel === "comments.json"
      || rel === "assets/library.json"
      || rel.startsWith(".hypit/")
      || rel.startsWith("exports/")
    ) {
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
    if (rel.startsWith("assets/") && rel !== "assets/library.json") {
      assetRelPaths.add(rel.slice("assets/".length));
    }
    if (rel === "timeline.svml") {
      if (typeof file.content !== "string") throw new Error(`Pack "${packId}" missing timeline.svml content.`);
      const project = readNleProject(file.content);
      if (options.allowCrossPackDependencies !== true) {
        for (const sym of collectNleProjectPackageSymbols(project)) {
          const parsed = parsePackPackageName(sym.package);
          if (parsed !== undefined && parsed.packId !== packId && parsed.packId !== corePackId) {
            throw new Error(
              `Pack "${packId}" timeline.svml violates zero cross-Pack dependency rule: references "${sym.package}" (only "@${packId}/*" and "@${corePackId}/*" allowed).`,
            );
          }
        }
      }
    }
    if (rel.startsWith("components/") && /\.(?:[cm]?js|[cm]?ts|tsx)$/u.test(rel) && typeof file.content === "string") {
      componentFiles.push(file);
    }
  }

  for (const file of componentFiles) {
    const cleaned = stripCommentsForStaticCheck(file.content);
    for (const rule of FORBIDDEN_WORKER_DOM_PATTERNS) {
      if (rule.pattern.test(cleaned)) {
        throw new Error(`Pack "${packId}" (${file.relPath}) violates pure-Worker contract: found ${rule.label}.`);
      }
    }
    for (const defaultRel of collectStaticDefaultAssets(file.content)) {
      if (defaultRel.startsWith("/") || defaultRel.startsWith("assets/") || defaultRel.includes("..") || defaultRel.includes(":")) {
        throw new Error(`Pack "${packId}" (${file.relPath}) declares invalid defaultAsset path "${defaultRel}".`);
      }
      if (!assetRelPaths.has(defaultRel)) {
        throw new Error(`Pack "${packId}" (${file.relPath}) declares defaultAsset "${defaultRel}" not found under assets/ or media.lock.json.`);
      }
    }
  }

  if (!sawManifest) {
    throw new Error(`Pack "${packId}" is missing required pack.json.`);
  }
  return { manifest, ...(mediaLock === undefined ? {} : { mediaLock }), assetRelPaths };
}
