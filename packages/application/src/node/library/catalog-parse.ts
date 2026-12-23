import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { parseCasBlobMap } from "@hypit/project";
import {
  globalLibraryAssetKinds,
  globalLibraryCardCategories,
  globalLibraryCatalogFormat,
  type GlobalLibraryAssetKind,
  type GlobalLibraryAssetObject,
  type GlobalLibraryCardCategory,
  type GlobalLibraryCardEntry,
  type GlobalLibraryCardPreview,
  type GlobalLibraryCatalogIndex,
  type GlobalLibraryPackageEntry,
  type GlobalLibrarySubcategoryEntry,
} from "../../types.js";

export type ParseCatalogIndexOptions = {
  /** Throw on invalid or dangling cards instead of skipping them (recommended for publish/build validation). */
  readonly strict?: boolean;
};

const validAssetKinds = new Set<string>(globalLibraryAssetKinds);
const validCardCategories = new Set<string>(globalLibraryCardCategories);
const validProcessScopes = new Set(["item", "adjust", "track", "bus"]);
const validTimelines = new Set(["card", "text", "stamp"]);

const assetKindExtensions: Readonly<Record<GlobalLibraryAssetKind, readonly string[]>> = {
  video: [".mp4", ".mov", ".webm", ".mkv"],
  image: [".png", ".jpg", ".jpeg", ".webp", ".avif", ".svg", ".exr"],
  audio: [".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg"],
  lut: [".cube"],
  font: [".woff2", ".woff", ".ttf", ".otf"],
  lottie: [".lottie.json", ".lottie"],
  "model-3d": [".glb", ".gltf"],
  data: [".json", ".csv", ".srt", ".vtt"],
};

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseSemver(version: string): readonly [number, number, number, string | undefined] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

/** Returns true when `current` satisfies `>= minimum` (or when either version is absent/unparseable). */
export function isEngineVersionSatisfied(current: string | undefined, minimum: string | undefined): boolean {
  if (current === undefined || minimum === undefined) return true;
  const cur = parseSemver(current);
  const min = parseSemver(minimum);
  if (cur === undefined || min === undefined) return true;
  for (let i = 0; i < 3; i += 1) {
    if (cur[i]! !== min[i]!) return cur[i]! > min[i]!;
  }
  if (min[3] === undefined) return cur[3] === undefined;
  if (cur[3] === undefined) return true;
  return cur[3] >= min[3];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveCatalogUrl(raw: string, baseUrl: string | undefined): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith("http://")
    || trimmed.startsWith("https://")
    || trimmed.startsWith("file://")
    || isAbsolute(trimmed)
  ) {
    return trimmed;
  }
  if (baseUrl !== undefined) {
    try {
      return new URL(trimmed, baseUrl).href;
    } catch {
      // Fall through to raw string when baseUrl is not a valid URL.
    }
  }
  return trimmed;
}

function resolvePreview(raw: unknown, baseUrl: string | undefined): GlobalLibraryCardPreview | undefined {
  if (!isPlainObject(raw)) return undefined;
  const poster = typeof raw.poster === "string" && raw.poster.trim().length > 0
    ? resolveCatalogUrl(raw.poster, baseUrl)
    : undefined;
  const motion = typeof raw.motion === "string" && raw.motion.trim().length > 0
    ? resolveCatalogUrl(raw.motion, baseUrl)
    : undefined;
  const audio = typeof raw.audio === "string" && raw.audio.trim().length > 0
    ? resolveCatalogUrl(raw.audio, baseUrl)
    : undefined;
  if (poster === undefined && motion === undefined && audio === undefined) return undefined;
  return {
    ...(poster === undefined ? {} : { poster }),
    ...(motion === undefined ? {} : { motion }),
    ...(audio === undefined ? {} : { audio }),
  };
}

function parseAssetObject(id: string, raw: unknown, baseUrl: string | undefined): GlobalLibraryAssetObject {
  if (!isPlainObject(raw)) {
    throw new Error(`Global Library asset ${id} must be an object.`);
  }
  if (typeof raw.kind !== "string" || !validAssetKinds.has(raw.kind)) {
    throw new Error(`Global Library asset ${id} has invalid kind.`);
  }
  const kind = raw.kind as GlobalLibraryAssetKind;
  if (typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new Error(`Global Library asset ${id} requires a non-empty name.`);
  }
  const name = raw.name.trim();
  if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
    throw new Error(`Global Library asset ${id} name "${name}" must be a single filename.`);
  }
  const lower = name.toLowerCase();
  const allowedExts = assetKindExtensions[kind];
  if (!allowedExts.some(ext => lower.endsWith(ext))) {
    throw new Error(
      `Global Library asset ${id} (${kind}) filename "${name}" must end with one of: ${allowedExts.join(", ")}.`,
    );
  }
  if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
    throw new Error(`Global Library asset ${id} requires a non-empty url.`);
  }
  return {
    kind,
    name,
    url: resolveCatalogUrl(raw.url, baseUrl),
    ...(typeof raw.mediaType === "string" && raw.mediaType.trim().length > 0 ? { mediaType: raw.mediaType.trim() } : {}),
    ...(typeof raw.bytes === "number" && Number.isSafeInteger(raw.bytes) && raw.bytes >= 0 ? { bytes: raw.bytes } : {}),
    ...(typeof raw.sha256 === "string" && raw.sha256.trim().length > 0 ? { sha256: raw.sha256.trim() } : {}),
    ...(typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) && raw.durationSeconds >= 0
      ? { durationSeconds: raw.durationSeconds }
      : {}),
    ...(typeof raw.width === "number" && Number.isSafeInteger(raw.width) && raw.width > 0 ? { width: raw.width } : {}),
    ...(typeof raw.height === "number" && Number.isSafeInteger(raw.height) && raw.height > 0 ? { height: raw.height } : {}),
    ...(typeof raw.fps === "number" && Number.isFinite(raw.fps) && raw.fps > 0 ? { fps: raw.fps } : {}),
    ...(typeof raw.alpha === "boolean" ? { alpha: raw.alpha } : {}),
    ...(typeof raw.bpm === "number" && Number.isFinite(raw.bpm) && raw.bpm > 0 ? { bpm: raw.bpm } : {}),
    ...(typeof raw.loopable === "boolean" ? { loopable: raw.loopable } : {}),
    ...(typeof raw.license === "string" && raw.license.trim().length > 0 ? { license: raw.license.trim() } : {}),
  };
}

function parseCard(raw: unknown, index: number, baseUrl: string | undefined): GlobalLibraryCardEntry {
  if (!isPlainObject(raw)) {
    throw new Error(`Global Library card[${index}] must be an object.`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Global Library card[${index}] requires a non-empty id.`);
  }
  const id = raw.id.trim();
  if (typeof raw.category !== "string" || !validCardCategories.has(raw.category)) {
    throw new Error(`Global Library card ${id} has invalid category ${String(raw.category)}.`);
  }
  const category = raw.category as GlobalLibraryCardCategory;
  if (typeof raw.title !== "string" && !isPlainObject(raw.title)) {
    throw new Error(`Global Library card ${id} requires a title.`);
  }
  const preview = resolvePreview(raw.preview, baseUrl);
  if (raw.kind === "asset") {
    if (typeof raw.asset !== "string" || raw.asset.trim().length === 0) {
      throw new Error(`Global Library asset card ${id} requires a non-empty asset reference.`);
    }
    return {
      ...(raw as unknown as Extract<GlobalLibraryCardEntry, { kind: "asset" }>),
      id,
      category,
      asset: raw.asset.trim(),
      ...(preview === undefined ? {} : { preview }),
    };
  }
  if (raw.kind !== "component" && raw.kind !== "process" && raw.kind !== "transition") {
    throw new Error(`Global Library card ${id} has invalid kind ${String(raw.kind)}.`);
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`Global Library card ${id} requires a non-empty package.`);
  }
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`Global Library card ${id} requires a non-empty offering.`);
  }
  let scopes: readonly ("item" | "adjust" | "track" | "bus")[] | undefined;
  if (raw.scopes !== undefined) {
    if (!Array.isArray(raw.scopes) || raw.scopes.length === 0
      || !raw.scopes.every(scope => typeof scope === "string" && validProcessScopes.has(scope))) {
      throw new Error(`Global Library card ${id} has invalid scopes.`);
    }
    scopes = raw.scopes as readonly ("item" | "adjust" | "track" | "bus")[];
  }
  let timeline: "card" | "text" | "stamp" | undefined;
  if (raw.timeline !== undefined) {
    if (typeof raw.timeline !== "string" || !validTimelines.has(raw.timeline)) {
      throw new Error(`Global Library card ${id} has invalid timeline ${String(raw.timeline)}.`);
    }
    timeline = raw.timeline as "card" | "text" | "stamp";
  }
  return {
    ...(raw as unknown as Exclude<GlobalLibraryCardEntry, { kind: "asset" }>),
    id,
    category,
    package: raw.package.trim(),
    offering: raw.offering.trim(),
    ...(scopes === undefined ? {} : { scopes }),
    ...(timeline === undefined ? {} : { timeline }),
    ...(preview === undefined ? {} : { preview }),
  };
}

export function parseCatalogIndex(
  raw: unknown,
  baseUrl?: string,
  options: ParseCatalogIndexOptions = {},
): GlobalLibraryCatalogIndex {
  const strict = options.strict === true;
  if (!isPlainObject(raw)) {
    throw new Error("Global Library catalog index must be a JSON object.");
  }
  if (raw.format !== globalLibraryCatalogFormat) {
    throw new Error(`Global Library catalog index requires format ${globalLibraryCatalogFormat}.`);
  }
  if (!isPlainObject(raw.packages)) {
    throw new Error("Global Library catalog index requires a packages object.");
  }
  if (!isPlainObject(raw.assets)) {
    throw new Error("Global Library catalog index requires an assets object.");
  }
  if (!Array.isArray(raw.cards)) {
    throw new Error("Global Library catalog index requires a cards array.");
  }

  const packages: Record<string, GlobalLibraryPackageEntry> = {};
  for (const [name, entry] of Object.entries(raw.packages)) {
    if (!isPlainObject(entry) || typeof entry.version !== "string" || entry.version.trim().length === 0) {
      throw new Error(`Global Library package entry ${name} requires a version string.`);
    }
    let blobs: GlobalLibraryPackageEntry["blobs"];
    if (entry.blobs !== undefined) {
      try {
        blobs = parseCasBlobMap(entry.blobs, baseUrl, `Global Library package ${name}.blobs`);
      } catch (error) {
        if (strict) throw error;
        continue;
      }
    }
    packages[name] = {
      version: entry.version.trim(),
      ...(typeof entry.tarballUrl === "string" && entry.tarballUrl.trim().length > 0
        ? { tarballUrl: resolveCatalogUrl(entry.tarballUrl, baseUrl) }
        : {}),
      ...(typeof entry.sha256 === "string" && entry.sha256.trim().length > 0 ? { sha256: entry.sha256.trim() } : {}),
      ...(typeof entry.bytes === "number" && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 ? { bytes: entry.bytes } : {}),
      ...(blobs === undefined ? {} : { blobs }),
      ...(typeof entry.minEngineVersion === "string" && entry.minEngineVersion.trim().length > 0
        ? { minEngineVersion: entry.minEngineVersion.trim() }
        : {}),
      ...(entry.bundled === true ? { bundled: true } : {}),
    };
  }

  const assets: Record<string, GlobalLibraryAssetObject> = {};
  for (const [id, entry] of Object.entries(raw.assets)) {
    try {
      assets[id] = parseAssetObject(id, entry, baseUrl);
    } catch (error) {
      if (strict) throw error;
    }
  }

  const subcategories: Record<string, readonly GlobalLibrarySubcategoryEntry[]> = {};
  if (isPlainObject(raw.subcategories)) {
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (!validCardCategories.has(category)) {
        if (strict) throw new Error(`Global Library subcategories references unknown category ${category}.`);
        continue;
      }
      if (Array.isArray(list)) {
        subcategories[category] = list as readonly GlobalLibrarySubcategoryEntry[];
      }
    }
  }

  const cards: GlobalLibraryCardEntry[] = [];
  const seenCardIds = new Set<string>();
  for (let idx = 0; idx < raw.cards.length; idx += 1) {
    try {
      const card = parseCard(raw.cards[idx], idx, baseUrl);
      if (seenCardIds.has(card.id)) {
        throw new Error(`Global Library catalog repeats card id "${card.id}".`);
      }
      if (card.kind === "asset") {
        if (!Object.hasOwn(assets, card.asset)) {
          throw new Error(`Global Library asset card "${card.id}" references missing asset "${card.asset}".`);
        }
      } else {
        if (!Object.hasOwn(packages, card.package)) {
          throw new Error(`Global Library card "${card.id}" references missing package "${card.package}".`);
        }
        for (const [slot, assetRef] of Object.entries(card.overrides?.assets ?? {})) {
          if (!assetRef.startsWith("assets/") && !Object.hasOwn(assets, assetRef)) {
            throw new Error(
              `Global Library card "${card.id}" override asset slot "${slot}" references missing asset "${assetRef}".`,
            );
          }
        }
      }
      if (strict && card.subcategories !== undefined) {
        const declared = subcategories[card.category];
        if (declared !== undefined && declared.length > 0) {
          const allowedSubs = new Set(declared.map(sub => sub.id));
          for (const subId of card.subcategories) {
            if (!allowedSubs.has(subId)) {
              throw new Error(
                `Global Library card "${card.id}" references undeclared subcategory "${subId}" for category "${card.category}".`,
              );
            }
          }
        }
      }
      seenCardIds.add(card.id);
      cards.push(card);
    } catch (error) {
      if (strict) throw error;
    }
  }

  return {
    format: globalLibraryCatalogFormat,
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    packages,
    assets,
    subcategories: subcategories as GlobalLibraryCatalogIndex["subcategories"],
    cards,
  };
}
