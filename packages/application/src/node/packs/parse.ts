import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { assertNpmPackageName, assertPackId } from "@hypit/project";
import {
  packAssetKinds,
  packCardCategories,
  packEntitlements,
  packManifestFormat,
  packsIndexFormat,
  type PackAssetKind,
  type PackAuthor,
  type PackBoxArt,
  type PackCardCategory,
  type PackCardEntry,
  type PackCardPreview,
  type PackEntitlement,
  type PackLocalizedText,
  type PackManifest,
  type PacksRemoteIndex,
  type PackSlotsSummary,
  type PackSubcategoryEntry,
  type RemotePackIndexEntry,
} from "../../packs.js";

export type ParsePackOptions = {
  readonly strict?: boolean;
};

const validCardCategories = new Set<string>(packCardCategories);
const validAssetKinds = new Set<string>(packAssetKinds);
const validEntitlements = new Set<string>(packEntitlements);
const validProcessScopes = new Set(["item", "adjust", "track", "bus"]);
const validTimelines = new Set(["card", "text", "stamp"]);

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseSemver(version: string): readonly [number, number, number, string | undefined] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

/** Compare two semver strings: >0 if a > b, <0 if a < b, 0 if equal or unparseable. */
export function compareSemver(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) return 0;
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa === undefined || pb === undefined) return 0;
  if (pa[0] !== pb[0]) return pa[0] - pb[0];
  if (pa[1] !== pb[1]) return pa[1] - pb[1];
  if (pa[2] !== pb[2]) return pa[2] - pb[2];
  if (pa[3] === pb[3]) return 0;
  if (pa[3] === undefined) return 1;
  if (pb[3] === undefined) return -1;
  return pa[3] < pb[3] ? -1 : 1;
}

/** Returns true when `current` satisfies `>= minimum` (or when either version is absent/unparseable). */
export function isEngineVersionSatisfied(current: string | undefined, minimum: string | undefined): boolean {
  if (current === undefined || minimum === undefined) return true;
  return compareSemver(current, minimum) >= 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseLocalizedText(raw: unknown, label: string): PackLocalizedText {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) throw new Error(`${label} must be non-empty.`);
    return trimmed;
  }
  if (!isPlainObject(raw)) {
    throw new Error(`${label} must be a string or localized text map.`);
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) throw new Error(`${label} must include at least one locale entry.`);
  const out: Record<string, string> = {};
  for (const [locale, text] of entries) {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new Error(`${label}.${locale} must be a non-empty string.`);
    }
    out[locale.trim()] = text.trim();
  }
  return out;
}

function resolveMaybeUrl(raw: string, baseUrl: string | undefined): string {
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
      // Keep relative path when baseUrl is not a valid URL.
    }
  }
  return trimmed;
}

function parseAuthor(raw: unknown, label: string): PackAuthor | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw) || typeof raw.name !== "string" || raw.name.trim().length === 0) {
    throw new Error(`${label} must be an object with a non-empty name.`);
  }
  return {
    name: raw.name.trim(),
    ...(typeof raw.handle === "string" && raw.handle.trim().length > 0 ? { handle: raw.handle.trim() } : {}),
    ...(typeof raw.url === "string" && raw.url.trim().length > 0 ? { url: raw.url.trim() } : {}),
  };
}

function parseBoxArt(raw: unknown, baseUrl: string | undefined): PackBoxArt | undefined {
  if (!isPlainObject(raw)) return undefined;
  const cover = typeof raw.cover === "string" && raw.cover.trim().length > 0
    ? resolveMaybeUrl(raw.cover, baseUrl)
    : undefined;
  const motion = typeof raw.motion === "string" && raw.motion.trim().length > 0
    ? resolveMaybeUrl(raw.motion, baseUrl)
    : undefined;
  const palette = Array.isArray(raw.palette)
    ? raw.palette.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map(s => s.trim())
    : undefined;
  const spineTitle = typeof raw.spineTitle === "string" && raw.spineTitle.trim().length > 0
    ? raw.spineTitle.trim()
    : undefined;
  let obi: PackBoxArt["obi"];
  if (isPlainObject(raw.obi) && typeof raw.obi.title === "string" && raw.obi.title.trim().length > 0) {
    obi = {
      title: raw.obi.title.trim(),
      ...(typeof raw.obi.subtitle === "string" && raw.obi.subtitle.trim().length > 0 ? { subtitle: raw.obi.subtitle.trim() } : {}),
    };
  }
  if (
    cover === undefined
    && motion === undefined
    && (palette === undefined || palette.length === 0)
    && spineTitle === undefined
    && obi === undefined
  ) {
    return undefined;
  }
  return {
    ...(cover === undefined ? {} : { cover }),
    ...(motion === undefined ? {} : { motion }),
    ...(palette === undefined || palette.length === 0 ? {} : { palette }),
    ...(spineTitle === undefined ? {} : { spineTitle }),
    ...(obi === undefined ? {} : { obi }),
  };
}

function parsePreview(raw: unknown, baseUrl: string | undefined): PackCardPreview | undefined {
  if (!isPlainObject(raw)) return undefined;
  const poster = typeof raw.poster === "string" && raw.poster.trim().length > 0
    ? resolveMaybeUrl(raw.poster, baseUrl)
    : undefined;
  const motion = typeof raw.motion === "string" && raw.motion.trim().length > 0
    ? resolveMaybeUrl(raw.motion, baseUrl)
    : undefined;
  const audio = typeof raw.audio === "string" && raw.audio.trim().length > 0
    ? resolveMaybeUrl(raw.audio, baseUrl)
    : undefined;
  if (poster === undefined && motion === undefined && audio === undefined) return undefined;
  return {
    ...(poster === undefined ? {} : { poster }),
    ...(motion === undefined ? {} : { motion }),
    ...(audio === undefined ? {} : { audio }),
  };
}

function assertCleanPackAssetRelPath(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${label} must be a non-empty relative path.`);
  }
  const normalized = raw.trim().replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (
    normalized.startsWith("/")
    || normalized.includes(":")
    || segments.some(seg => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new Error(`${label} must be a clean Pack-relative asset path without ".." or ":": "${raw}".`);
  }
  return segments.join("/");
}

function parseCard(raw: unknown, index: number, baseUrl: string | undefined): PackCardEntry {
  if (!isPlainObject(raw)) {
    throw new Error(`Pack card[${index}] must be an object.`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Pack card[${index}] requires a non-empty id.`);
  }
  const id = raw.id.trim();
  if (typeof raw.category !== "string" || !validCardCategories.has(raw.category)) {
    throw new Error(`Pack card "${id}" has invalid category "${String(raw.category)}".`);
  }
  const category = raw.category as PackCardCategory;
  const title = parseLocalizedText(raw.title, `Pack card "${id}".title`);
  const description = raw.description === undefined ? undefined : parseLocalizedText(raw.description, `Pack card "${id}".description`);
  const subcategories = Array.isArray(raw.subcategories)
    ? raw.subcategories.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
    : undefined;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
    : undefined;
  const preview = parsePreview(raw.preview, baseUrl);

  const base = {
    id,
    category,
    title,
    ...(description === undefined ? {} : { description }),
    ...(subcategories === undefined || subcategories.length === 0 ? {} : { subcategories }),
    ...(tags === undefined || tags.length === 0 ? {} : { tags }),
    ...(preview === undefined ? {} : { preview }),
  };

  if (raw.kind === "asset") {
    const asset = assertCleanPackAssetRelPath(raw.asset, `Pack asset card "${id}".asset`);
    const assetKind = typeof raw.assetKind === "string" && validAssetKinds.has(raw.assetKind)
      ? raw.assetKind as PackAssetKind
      : undefined;
    return {
      ...base,
      kind: "asset",
      asset,
      ...(assetKind === undefined ? {} : { assetKind }),
      ...(typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) && raw.durationSeconds >= 0
        ? { durationSeconds: raw.durationSeconds }
        : {}),
      ...(typeof raw.width === "number" && Number.isSafeInteger(raw.width) && raw.width > 0 ? { width: raw.width } : {}),
      ...(typeof raw.height === "number" && Number.isSafeInteger(raw.height) && raw.height > 0 ? { height: raw.height } : {}),
    };
  }

  if (raw.kind !== "component" && raw.kind !== "process" && raw.kind !== "transition") {
    throw new Error(`Pack card "${id}" has invalid kind "${String(raw.kind)}".`);
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`Pack card "${id}" requires a non-empty package.`);
  }
  const pkg = raw.package.trim();
  assertNpmPackageName(pkg, `Pack card "${id}".package`);
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`Pack card "${id}" requires a non-empty offering.`);
  }
  const offering = raw.offering.trim();

  let scopes: readonly ("item" | "adjust" | "track" | "bus")[] | undefined;
  if (raw.scopes !== undefined) {
    if (!Array.isArray(raw.scopes) || raw.scopes.length === 0
      || !raw.scopes.every(scope => typeof scope === "string" && validProcessScopes.has(scope))) {
      throw new Error(`Pack card "${id}" has invalid scopes.`);
    }
    scopes = raw.scopes as readonly ("item" | "adjust" | "track" | "bus")[];
  }

  let timeline: "card" | "text" | "stamp" | undefined;
  if (raw.timeline !== undefined) {
    if (typeof raw.timeline !== "string" || !validTimelines.has(raw.timeline)) {
      throw new Error(`Pack card "${id}" has invalid timeline "${String(raw.timeline)}".`);
    }
    timeline = raw.timeline as "card" | "text" | "stamp";
  }

  let overrides = raw.overrides as PackCardEntry extends { overrides?: infer O } ? O : never;
  if (isPlainObject(raw.overrides)) {
    const rawAssets = raw.overrides.assets;
    let normalizedAssets: Record<string, string> | undefined;
    if (rawAssets !== undefined) {
      if (!isPlainObject(rawAssets)) {
        throw new Error(`Pack card "${id}".overrides.assets must be an object.`);
      }
      normalizedAssets = {};
      for (const [slot, assetRel] of Object.entries(rawAssets)) {
        normalizedAssets[slot] = assertCleanPackAssetRelPath(assetRel, `Pack card "${id}".overrides.assets.${slot}`);
      }
    }
    overrides = {
      ...(raw.overrides as Record<string, unknown>),
      ...(normalizedAssets === undefined ? {} : { assets: normalizedAssets }),
    } as typeof overrides;
  }

  return {
    ...base,
    kind: raw.kind,
    package: pkg,
    offering,
    ...(raw.medium === "picture" || raw.medium === "audio" ? { medium: raw.medium } : {}),
    ...(timeline === undefined ? {} : { timeline }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(raw.edgeTimed === true ? { edgeTimed: true } : {}),
    ...(overrides === undefined ? {} : { overrides }),
  };
}

/**
 * Parse a `pack.json` manifest (`hypit.pack.v1`).
 * `version` defaults to `"0.1.0"` for minimal personal Packs (`{ format, id, title }`).
 * `cards`, `subcategories`, and `boxArt` are completely optional.
 */
export function parsePackManifest(
  raw: unknown,
  baseUrl?: string,
  options: ParsePackOptions = {},
): PackManifest {
  const strict = options.strict === true;
  if (!isPlainObject(raw)) {
    throw new Error("Pack manifest must be a JSON object.");
  }
  if (raw.format !== packManifestFormat) {
    throw new Error(`Pack manifest requires format "${packManifestFormat}".`);
  }
  assertPackId(raw.id, "Pack manifest id");
  const id = raw.id;
  const version = typeof raw.version === "string" && raw.version.trim().length > 0
    ? raw.version.trim()
    : (strict ? (() => { throw new Error(`Pack "${id}" requires a non-empty version.`); })() : "0.1.0");
  const title = parseLocalizedText(raw.title, `Pack "${id}".title`);
  const description = raw.description === undefined ? undefined : parseLocalizedText(raw.description, `Pack "${id}".description`);
  const author = parseAuthor(raw.author, `Pack "${id}".author`);
  const minEngineVersion = typeof raw.minEngineVersion === "string" && raw.minEngineVersion.trim().length > 0
    ? raw.minEngineVersion.trim()
    : undefined;
  const boxArt = parseBoxArt(raw.boxArt, baseUrl);

  const subcategories: Partial<Record<PackCardCategory, readonly PackSubcategoryEntry[]>> = {};
  if (raw.subcategories !== undefined) {
    if (!isPlainObject(raw.subcategories)) {
      throw new Error(`Pack "${id}".subcategories must be an object.`);
    }
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (!validCardCategories.has(category)) {
        if (strict) throw new Error(`Pack "${id}".subcategories references unknown category "${category}".`);
        continue;
      }
      if (!Array.isArray(list)) {
        if (strict) throw new Error(`Pack "${id}".subcategories.${category} must be an array.`);
        continue;
      }
      const parsedSubs: PackSubcategoryEntry[] = [];
      for (const entry of list) {
        if (!isPlainObject(entry) || typeof entry.id !== "string" || entry.id.trim().length === 0) {
          if (strict) throw new Error(`Pack "${id}".subcategories.${category} contains invalid entry.`);
          continue;
        }
        parsedSubs.push({
          id: entry.id.trim(),
          label: parseLocalizedText(entry.label, `Pack "${id}".subcategories.${category}.${entry.id}`),
        });
      }
      if (parsedSubs.length > 0) {
        subcategories[category as PackCardCategory] = parsedSubs;
      }
    }
  }

  let cards: PackCardEntry[] | undefined;
  if (raw.cards !== undefined) {
    if (!Array.isArray(raw.cards)) {
      throw new Error(`Pack "${id}".cards must be an array.`);
    }
    cards = [];
    const seenCardIds = new Set<string>();
    for (let idx = 0; idx < raw.cards.length; idx += 1) {
      try {
        const card = parseCard(raw.cards[idx], idx, baseUrl);
        if (seenCardIds.has(card.id)) {
          throw new Error(`Pack "${id}" repeats card id "${card.id}".`);
        }
        seenCardIds.add(card.id);
        cards.push(card);
      } catch (error) {
        if (strict) throw error;
      }
    }
  }

  return {
    format: packManifestFormat,
    id,
    version,
    title,
    ...(description === undefined ? {} : { description }),
    ...(author === undefined ? {} : { author }),
    ...(minEngineVersion === undefined ? {} : { minEngineVersion }),
    ...(boxArt === undefined ? {} : { boxArt }),
    ...(Object.keys(subcategories).length === 0 ? {} : { subcategories }),
    ...(cards === undefined ? {} : { cards }),
  };
}

function parseSlotsSummary(raw: unknown): Partial<PackSlotsSummary> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, boolean | number> = {};
  for (const key of ["hasSkill", "hasComponents", "hasAssets", "hasTimeline", "hasCanvas", "hasScripts"] as const) {
    if (typeof raw[key] === "boolean") out[key] = raw[key];
  }
  for (const key of ["componentCount", "assetCount", "cardCount"] as const) {
    if (typeof raw[key] === "number" && Number.isSafeInteger(raw[key]) && raw[key] >= 0) out[key] = raw[key];
  }
  return Object.keys(out).length > 0 ? out as Partial<PackSlotsSummary> : undefined;
}

/** Parse a remote `packs/v1` index snapshot (`hypit.packs-index.v1`). */
export function parsePacksIndex(
  raw: unknown,
  baseUrl?: string,
  options: ParsePackOptions = {},
): PacksRemoteIndex {
  const strict = options.strict === true;
  if (!isPlainObject(raw)) {
    throw new Error("Packs index snapshot must be a JSON object.");
  }
  if (raw.format !== packsIndexFormat) {
    throw new Error(`Packs index snapshot requires format "${packsIndexFormat}".`);
  }
  if (!Array.isArray(raw.packs)) {
    throw new Error("Packs index snapshot requires a packs array.");
  }
  const seenIds = new Set<string>();
  const packs: RemotePackIndexEntry[] = [];
  for (let i = 0; i < raw.packs.length; i += 1) {
    const entry = raw.packs[i];
    try {
      if (!isPlainObject(entry)) throw new Error(`packs[${i}] must be an object.`);
      assertPackId(entry.id, `packs[${i}].id`);
      const id = entry.id;
      if (id.startsWith("my.") || id.startsWith("local.")) {
        throw new Error(`Remote packs index must not contain private namespace "${id}".`);
      }
      if (seenIds.has(id)) throw new Error(`Duplicate pack id "${id}" in packs index.`);
      if (typeof entry.version !== "string" || entry.version.trim().length === 0) {
        throw new Error(`Pack "${id}" requires a non-empty version.`);
      }
      const title = parseLocalizedText(entry.title, `Pack "${id}".title`);
      const description = entry.description === undefined ? undefined : parseLocalizedText(entry.description, `Pack "${id}".description`);
      const author = parseAuthor(entry.author, `Pack "${id}".author`);
      const entitlement: PackEntitlement = typeof entry.entitlement === "string" && validEntitlements.has(entry.entitlement)
        ? entry.entitlement as PackEntitlement
        : (strict ? (() => { throw new Error(`Pack "${id}" has invalid entitlement "${String(entry.entitlement)}".`); })() : "free");
      if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
        throw new Error(`Pack "${id}" requires positive integer bytes.`);
      }
      const sha256 = typeof entry.sha256 === "string" && /^[0-9a-f]{64}$/u.test(entry.sha256)
        ? entry.sha256
        : undefined;
      if (strict && entry.sha256 !== undefined && sha256 === undefined) {
        throw new Error(`Pack "${id}".sha256 must be a 64-character lowercase hex digest.`);
      }
      const minEngineVersion = typeof entry.minEngineVersion === "string" && entry.minEngineVersion.trim().length > 0
        ? entry.minEngineVersion.trim()
        : undefined;
      const boxArt = parseBoxArt(entry.boxArt, baseUrl);
      const slots = parseSlotsSummary(entry.slots);
      const manifestUrl = typeof entry.manifestUrl === "string" && entry.manifestUrl.trim().length > 0
        ? resolveMaybeUrl(entry.manifestUrl, baseUrl)
        : undefined;
      const archiveUrl = typeof entry.archiveUrl === "string" && entry.archiveUrl.trim().length > 0
        ? resolveMaybeUrl(entry.archiveUrl, baseUrl)
        : undefined;
      seenIds.add(id);
      packs.push({
        id,
        version: entry.version.trim(),
        title,
        ...(description === undefined ? {} : { description }),
        ...(author === undefined ? {} : { author }),
        entitlement,
        bytes: entry.bytes,
        ...(sha256 === undefined ? {} : { sha256 }),
        ...(minEngineVersion === undefined ? {} : { minEngineVersion }),
        ...(boxArt === undefined ? {} : { boxArt }),
        ...(slots === undefined ? {} : { slots }),
        ...(manifestUrl === undefined ? {} : { manifestUrl }),
        ...(archiveUrl === undefined ? {} : { archiveUrl }),
      });
    } catch (error) {
      if (strict) throw error;
    }
  }
  return {
    format: packsIndexFormat,
    ...(typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0 ? { updatedAt: raw.updatedAt.trim() } : {}),
    packs,
  };
}
