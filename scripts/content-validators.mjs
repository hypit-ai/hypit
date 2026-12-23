// Pure contract validators bundled from Hypit's production readers. Only Node built-ins are required at the destination.
import { createHash } from "node:crypto";
import {
  isCapabilityId,
  isCapabilityProtocolId,
  readCapabilityDescriptor,
} from "../packages/execution/src/model.ts";
import { parseCatalogIndex } from "../packages/application/src/node/library/catalog-parse.ts";
import {
  resolveLibraryPackageEntry,
  safeLibraryPackageDirName,
} from "../packages/project/src/node/library-package.ts";
import { parseProjectManifest } from "../packages/project/src/manifest.ts";
import { readNleProject } from "../packages/nle/src/project.ts";

export {
  isCapabilityId,
  isCapabilityProtocolId,
  parseCatalogIndex,
  parseProjectManifest,
  readCapabilityDescriptor,
  readNleProject,
  resolveLibraryPackageEntry,
  safeLibraryPackageDirName,
};

export const cdnPointerFormat = "hypit.cdn-pointer.v1";
export const modelsSnapshotFormat = "hypit.models.v1";
export const librarySnapshotFormat = "hypit.global-library";
export const templatesSnapshotFormat = "hypit.templates.v1";
export const mediaLockFormat = "hypit.media-lock.v1";
export const casBlobPrefix = "objects/blobs/";

const validChannels = new Set(["models/v1", "library/v1", "templates/v1"]);

export const BINARY_MEDIA_EXTENSIONS = new Set([
  ".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi",
  ".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".opus",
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
  return BINARY_MEDIA_EXTENSIONS.has(base.slice(dot));
}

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

export function validateMediaLock(value, label = "media.lock.json") {
  const obj = plainObject(value, label, ["format", "files"]);
  if (obj.format !== mediaLockFormat) {
    throw new Error(`Unsupported ${label} format "${String(obj.format)}".`);
  }
  const rawFiles = plainObject(obj.files, `${label}.files`);
  const files = {};
  for (const relPath of Object.keys(rawFiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const clean = requireSafeRelativePath(relPath, `${label} path`);
    if (clean === "example.mp4" || clean === "poster.jpg" || clean === "media.lock.json") {
      throw new Error(`${label} must not contain "${clean}" (previews belong in catalog pointers).`);
    }
    if (clean.startsWith("previews/")) {
      throw new Error(`${label} must not contain top-level preview path "${clean}".`);
    }
    if (/(?:^|\/)components\/library\//u.test(clean)) {
      throw new Error(`${label} must not contain adopted library path "${clean}".`);
    }
    files[clean] = validateCasBlobPointer(rawFiles[relPath], `${label}.files["${clean}"]`);
  }
  return { format: mediaLockFormat, files };
}

function validateSnapshotBlobMap(raw, label) {
  if (raw === undefined) return undefined;
  const obj = plainObject(raw, label);
  const out = {};
  for (const relPath of Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const clean = requireSafeRelativePath(relPath, `${label} path`);
    const entry = plainObject(obj[relPath], `${label}["${clean}"]`, ["url", "sha256", "bytes"]);
    const url = nonEmptyString(entry.url, `${label}["${clean}"].url`);
    const sha256 = requireSha256(entry.sha256, `${label}["${clean}"].sha256`);
    if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
      throw new Error(`${label}["${clean}"].bytes must be a positive integer.`);
    }
    out[clean] = { url, sha256, bytes: entry.bytes };
  }
  return Object.keys(out).length === 0 ? undefined : out;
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

function localizedText(value, label) {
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

export function validateLibrarySnapshot(value, baseUrl = "https://cdn.hypit.ai/library/v1/snapshots/validation.json") {
  const parsed = parseCatalogIndex(value, baseUrl, { strict: true });
  for (const [pkgName, pkg] of Object.entries(parsed.packages)) {
    if (pkg.bundled === true) continue;
    if (!pkg.tarballUrl) {
      throw new Error(`Non-bundled library package "${pkgName}@${pkg.version}" requires tarballUrl.`);
    }
    requireSha256(pkg.sha256, `package ${pkgName} sha256`);
    if (typeof pkg.bytes !== "number" || !Number.isSafeInteger(pkg.bytes) || pkg.bytes <= 0) {
      throw new Error(`Non-bundled library package "${pkgName}@${pkg.version}" requires positive bytes.`);
    }
  }
  for (const [assetId, asset] of Object.entries(parsed.assets)) {
    requireSha256(asset.sha256, `asset ${assetId} sha256`);
    if (typeof asset.bytes !== "number" || !Number.isSafeInteger(asset.bytes) || asset.bytes <= 0) {
      throw new Error(`Library asset "${assetId}" requires positive bytes.`);
    }
  }
  return parsed;
}

export function validateTemplatesSnapshot(value) {
  const obj = plainObject(value, "templates snapshot", ["format", "categories", "templates"]);
  if (obj.format !== templatesSnapshotFormat) {
    throw new Error(`Unsupported templates snapshot format "${String(obj.format)}".`);
  }
  if (!Array.isArray(obj.categories) || obj.categories.length === 0) {
    throw new Error("Templates snapshot requires a non-empty categories array.");
  }
  const categoryIds = new Set();
  const categories = obj.categories.map((raw, i) => {
    const row = plainObject(raw, `templates categories[${i}]`, ["id", "label"]);
    const id = nonEmptyString(row.id, `templates categories[${i}].id`);
    if (categoryIds.has(id)) throw new Error(`Duplicate template category "${id}".`);
    categoryIds.add(id);
    return { id, label: localizedText(row.label, `templates categories[${i}].label`) };
  });

  if (!Array.isArray(obj.templates) || obj.templates.length === 0) {
    throw new Error("Templates snapshot requires a non-empty templates array.");
  }
  const templateIds = new Set();
  const templates = obj.templates.map((raw, i) => {
    const row = plainObject(raw, `templates[${i}]`, [
      "id", "category", "title", "description", "archiveUrl", "sha256", "bytes",
      "preview", "readmeUrl", "entry", "project", "blobs", "packages",
    ]);
    const id = nonEmptyString(row.id, `templates[${i}].id`);
    if (templateIds.has(id)) throw new Error(`Duplicate template id "${id}".`);
    templateIds.add(id);
    const category = nonEmptyString(row.category, `template ${id}.category`);
    if (!categoryIds.has(category)) {
      throw new Error(`Template "${id}" references unknown category "${category}".`);
    }
    const title = localizedText(row.title, `template ${id}.title`);
    const description = localizedText(row.description, `template ${id}.description`);
    const archiveUrl = nonEmptyString(row.archiveUrl, `template ${id}.archiveUrl`);
    const sha256 = requireSha256(row.sha256, `template ${id}.sha256`);
    if (typeof row.bytes !== "number" || !Number.isSafeInteger(row.bytes) || row.bytes <= 0) {
      throw new Error(`Template "${id}" requires positive integer bytes.`);
    }
    const previewObj = plainObject(row.preview, `template ${id}.preview`, ["poster", "motion"]);
    const preview = {};
    if (previewObj.poster !== undefined) preview.poster = nonEmptyString(previewObj.poster, `template ${id}.preview.poster`);
    if (previewObj.motion !== undefined) preview.motion = nonEmptyString(previewObj.motion, `template ${id}.preview.motion`);
    if (preview.poster === undefined && preview.motion === undefined) {
      throw new Error(`Template "${id}" preview must specify poster or motion.`);
    }
    const readmeUrl = row.readmeUrl === undefined ? undefined : nonEmptyString(row.readmeUrl, `template ${id}.readmeUrl`);
    const entry = row.entry === undefined ? undefined : requireSafeRelativePath(row.entry, `template ${id}.entry`);
    const project = row.project === undefined ? undefined : requireSafeRelativePath(row.project, `template ${id}.project`);
    if (entry === undefined && project === undefined) {
      throw new Error(`Template "${id}" must specify entry or project.`);
    }
    const blobs = validateSnapshotBlobMap(row.blobs, `template ${id}.blobs`);
    let packages;
    if (row.packages !== undefined) {
      if (!Array.isArray(row.packages)) {
        throw new Error(`Template "${id}".packages must be an array.`);
      }
      const seenPkgs = new Set();
      packages = [];
      for (const pkgRaw of row.packages) {
        const pkg = nonEmptyString(pkgRaw, `template ${id}.packages[]`);
        if (!pkg.startsWith("@hypit-library/") && !pkg.startsWith("@hypit/")) {
          throw new Error(`Template "${id}" package "${pkg}" must be an official @hypit-library/* or @hypit/* package.`);
        }
        if (seenPkgs.has(pkg)) throw new Error(`Template "${id}" duplicates package "${pkg}".`);
        seenPkgs.add(pkg);
        packages.push(pkg);
      }
    }
    return {
      id,
      category,
      title,
      description,
      archiveUrl,
      sha256,
      bytes: row.bytes,
      preview,
      ...(readmeUrl === undefined ? {} : { readmeUrl }),
      ...(entry === undefined ? {} : { entry }),
      ...(project === undefined ? {} : { project }),
      ...(blobs === undefined ? {} : { blobs }),
      ...(packages === undefined || packages.length === 0 ? {} : { packages }),
    };
  });
  return { format: templatesSnapshotFormat, categories, templates };
}

const FORBIDDEN_WORKER_DOM_PATTERNS = [
  { label: "document.* DOM API", pattern: /\bdocument\s*\./u },
  { label: "window.* DOM API", pattern: /\bwindow\s*\./u },
  { label: "querySelector DOM API", pattern: /\bquerySelector(?:All)?\s*\(/u },
  { label: "getComputedStyle DOM API", pattern: /\bgetComputedStyle\s*\(/u },
  { label: "getBoundingClientRect DOM API", pattern: /\bgetBoundingClientRect\s*\(/u },
  { label: "HTMLImageElement/HTMLVideoElement DOM API", pattern: /\bHTML(?:Image|Video|Canvas)Element\b/u },
  { label: "legacy HTML visual declaration", pattern: /(?:^|[{,\s])html\s*:/mu },
];

const FORBIDDEN_LEGACY_PACKAGE_PATTERNS = [
  { label: "legacy component/operator role field", pattern: /(?:^|[{,\s])role\s*:\s*["'](?:sticker|subtitle|text|effect|filter|component)["']/mu },
  { label: "legacy catalog layout field", pattern: /(?:^|[{,\s])layout\s*:\s*(?:canvas|\(\s*(?:canvas|\{))/mu },
];

function stripCommentsAndStringsForDomCheck(code) {
  // Keep string literals intact because canvas-leaf setup strings can themselves contain forbidden DOM calls;
  // strip only line and block comments so documentation comments do not trigger false positives.
  return code.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

/**
 * Strictly validate an official remote library package's manifest and JS/TS source files
 * against Hypit's pure-Worker + `@hypit/sdk` contract.
 * `sourceFiles` is an array of `{ relPath: string, content: string }` excluding `previews/`.
 */
export function validateLibraryPackageSources(pkgName, pkgJson, sourceFiles) {
  if (!pkgName.startsWith("@hypit-library/")) {
    throw new Error(`Official library package "${pkgName}" must use the "@hypit-library/*" namespace.`);
  }
  if (pkgJson?.type !== "module") {
    throw new Error(`Package "${pkgName}" must declare "type": "module" in package.json.`);
  }
  if (Array.isArray(pkgJson.files) && pkgJson.files.some(entry => String(entry).replace(/^\.\//u, "").replace(/\/$/u, "") === "previews")) {
    throw new Error(`Package "${pkgName}" must not include "previews" in package.json "files" (previews are served separately from objects/blobs/).`);
  }
  let hasSdkImport = false;
  for (const { relPath, content } of sourceFiles) {
    if (!/\.(?:[cm]?js|[cm]?ts|tsx)$/u.test(relPath)) continue;
    const cleaned = stripCommentsAndStringsForDomCheck(content);
    if (/from\s+["']@hypit\/(?:sdk|nle\/sdk)["']/u.test(cleaned)) {
      hasSdkImport = true;
    }
    for (const rule of FORBIDDEN_WORKER_DOM_PATTERNS) {
      if (rule.pattern.test(cleaned)) {
        throw new Error(`Package "${pkgName}" (${relPath}) violates pure-Worker contract: found ${rule.label}.`);
      }
    }
    for (const rule of FORBIDDEN_LEGACY_PACKAGE_PATTERNS) {
      if (rule.pattern.test(cleaned)) {
        throw new Error(`Package "${pkgName}" (${relPath}) contains discarded legacy schema: found ${rule.label}.`);
      }
    }
  }
  if (!hasSdkImport) {
    throw new Error(`Package "${pkgName}" must author its offerings with "@hypit/sdk" (defineComponent/defineProcess/defineTransition/definePack).`);
  }
}

/**
 * Strictly validate a template directory's project layout, manifests, SVML files, and component code.
 * `files` is an array of `{ relPath: string, content?: string }` (text files populate `content`).
 */
export function validateTemplateProjectSources(templateId, files) {
  for (const file of files) {
    const rel = file.relPath;
    if (rel === "pnpm-workspace.yaml" || rel.endsWith("/pnpm-workspace.yaml")) {
      throw new Error(`Template "${templateId}" contains legacy "${rel}"; use zero-node_modules components/ instead.`);
    }
    if (/(?:^|\/)packages\//u.test(rel)) {
      throw new Error(`Template "${templateId}" contains legacy "${rel}"; migrate project components to components/.`);
    }
    if (/(?:^|\/)components\/library\//u.test(rel)) {
      throw new Error(
        `Template "${templateId}" embeds adopted official library path "${rel}"; declare official packages in catalog/templates.json "packages" instead.`,
      );
    }
    if (isBinaryMediaPath(rel)) {
      throw new Error(
        `Template "${templateId}" contains raw binary media "${rel}"; ingest media into GCS CAS and reference via media.lock.json or catalog preview pointers.`,
      );
    }
    if (rel === "hypit.project.json" || rel.endsWith("/hypit.project.json")) {
      if (typeof file.content !== "string") throw new Error(`Template "${templateId}" missing content for ${rel}.`);
      parseProjectManifest(file.content);
    }
    if (rel.endsWith(".svml")) {
      if (typeof file.content !== "string") throw new Error(`Template "${templateId}" missing content for ${rel}.`);
      readNleProject(file.content);
    }
    if (/(?:^|\/)components\/.+\.(?:[cm]?js|[cm]?ts|tsx)$/u.test(rel) && typeof file.content === "string") {
      const cleaned = stripCommentsAndStringsForDomCheck(file.content);
      for (const rule of FORBIDDEN_WORKER_DOM_PATTERNS) {
        if (rule.pattern.test(cleaned)) {
          throw new Error(`Template "${templateId}" (${rel}) violates pure-Worker contract: found ${rule.label}.`);
        }
      }
    }
  }
}
