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

export {
  isCapabilityId,
  isCapabilityProtocolId,
  parseCatalogIndex,
  readCapabilityDescriptor,
  resolveLibraryPackageEntry,
  safeLibraryPackageDirName,
};

export const cdnPointerFormat = "hypit.cdn-pointer.v1";
export const modelsSnapshotFormat = "hypit.models.v1";
export const librarySnapshotFormat = "hypit.global-library";
export const templatesSnapshotFormat = "hypit.templates.v1";

const validChannels = new Set(["models/v1", "library/v1", "templates/v1"]);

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
      "preview", "readmeUrl", "entry", "project",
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
    };
  });
  return { format: templatesSnapshotFormat, categories, templates };
}
