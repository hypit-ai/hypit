import { isAbsolute } from "node:path";
import type { PackLocalizedText } from "@hypit/application";
import { classifyProjectAssetFile } from "@hypit/media";
import { assertPackId, corePackId, parsePackPackageName } from "@hypit/application";
import { assertNpmPackageName } from "@hypit/project";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { NleComponentTimelineAppearance, NleProcessScope } from "../index.js";
import {
  shelfAssetKinds,
  shelfCardCategories,
  shelfFormat,
  type ShelfAssetKind,
  type ShelfAudioPreview,
  type ShelfCard,
  type ShelfCardCategory,
  type ShelfCardOverrides,
  type ShelfCardRuntime,
  type ShelfSnapshot,
  type ShelfSubcategoryEntry,
  type ShelfVisualPreview,
} from "./shelf.js";

export type ParseShelfOptions = {
  readonly strict?: boolean;
};

const validCategories = new Set<string>(shelfCardCategories);
const validAssetKinds = new Set<string>(shelfAssetKinds);
const validProcessScopes = new Set<string>(["item", "adjust", "track", "bus"]);
const validTimelines = new Set<string>(["card", "text", "stamp"]);
const maxShelfWaveformSamples = 256;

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
  ) {
    return trimmed;
  }
  if (baseUrl !== undefined) {
    const isHttpBase = baseUrl.startsWith("http://") || baseUrl.startsWith("https://");
    if (isHttpBase || !isAbsolute(trimmed)) {
      try {
        return new URL(trimmed, baseUrl).href;
      } catch {
        // Keep raw path when baseUrl is not a valid URL.
      }
    }
  }
  return trimmed;
}

function parseVisualPreview(raw: unknown, baseUrl: string | undefined, label: string): ShelfVisualPreview | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`${label}.preview must be an object.`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "poster" && key !== "motion") {
      throw new Error(`${label}.preview only allows "poster" and "motion" (got "${key}").`);
    }
  }
  const poster = typeof raw.poster === "string" && raw.poster.trim().length > 0
    ? resolveMaybeUrl(raw.poster, baseUrl)
    : undefined;
  const motion = typeof raw.motion === "string" && raw.motion.trim().length > 0
    ? resolveMaybeUrl(raw.motion, baseUrl)
    : undefined;
  if (raw.poster !== undefined && poster === undefined) {
    throw new Error(`${label}.preview.poster must be a non-empty string.`);
  }
  if (raw.motion !== undefined && motion === undefined) {
    throw new Error(`${label}.preview.motion must be a non-empty string.`);
  }
  if (poster === undefined && motion === undefined) return undefined;
  return {
    ...(poster === undefined ? {} : { poster }),
    ...(motion === undefined ? {} : { motion }),
  };
}

function parseAudioPreview(raw: unknown, label: string): ShelfAudioPreview | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new Error(`${label}.preview must be an object.`);
  }
  for (const key of Object.keys(raw)) {
    if (key !== "waveform") {
      throw new Error(`${label}.preview only allows "waveform" on audio asset cards (got "${key}").`);
    }
  }
  if (raw.waveform === undefined) return undefined;
  if (!Array.isArray(raw.waveform) || raw.waveform.length === 0 || raw.waveform.length > maxShelfWaveformSamples) {
    throw new Error(`${label}.preview.waveform must be an array of 1..${maxShelfWaveformSamples} numbers in [0, 1].`);
  }
  const waveform: number[] = [];
  for (let i = 0; i < raw.waveform.length; i += 1) {
    const sample = raw.waveform[i];
    if (typeof sample !== "number" || !Number.isFinite(sample) || sample < 0 || sample > 1) {
      throw new Error(`${label}.preview.waveform[${i}] must be a finite number in [0, 1].`);
    }
    waveform.push(sample);
  }
  return { waveform };
}

function assertCleanPackAssetRelPath(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${label} must be a non-empty relative path.`);
  }
  const normalized = raw.trim().replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (
    normalized.startsWith("/")
    || normalized.startsWith("assets/")
    || normalized.includes(":")
    || segments.some(seg => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))
  ) {
    throw new Error(`${label} must be a clean Pack-relative asset path without "assets/", ".." or ":": "${raw}".`);
  }
  return segments.join("/");
}

function parseExactTime(raw: unknown, label: string): ExactTemporalValue {
  if (!isPlainObject(raw) || typeof raw.ticks !== "string" || !/^\d+$/u.test(raw.ticks) || BigInt(raw.ticks) <= 0n) {
    throw new Error(`${label}.ticks must be a positive integer string.`);
  }
  if (!isPlainObject(raw.timeBase)
    || typeof raw.timeBase.numerator !== "number" || !Number.isSafeInteger(raw.timeBase.numerator) || raw.timeBase.numerator <= 0
    || typeof raw.timeBase.denominator !== "number" || !Number.isSafeInteger(raw.timeBase.denominator) || raw.timeBase.denominator <= 0) {
    throw new Error(`${label}.timeBase requires positive integer numerator and denominator.`);
  }
  return {
    ticks: raw.ticks,
    timeBase: { numerator: raw.timeBase.numerator, denominator: raw.timeBase.denominator },
  };
}

function parseRuntime(raw: unknown, expectedKind: "component" | "process" | "transition", label: string): ShelfCardRuntime {
  if (!isPlainObject(raw)) {
    throw new Error(`${label}.runtime must be an object.`);
  }
  if (raw.kind !== expectedKind) {
    throw new Error(`${label}.runtime.kind must be "${expectedKind}".`);
  }
  if (raw.kind === "component") {
    if (typeof raw.timeline !== "string" || !validTimelines.has(raw.timeline)) {
      throw new Error(`${label}.runtime.timeline must be "card", "text", or "stamp".`);
    }
    return {
      kind: "component",
      timeline: raw.timeline as NleComponentTimelineAppearance,
      defaultDuration: parseExactTime(raw.defaultDuration, `${label}.runtime.defaultDuration`),
    };
  }
  if (raw.kind === "process") {
    if (raw.medium !== "picture" && raw.medium !== "audio") {
      throw new Error(`${label}.runtime.medium must be "picture" or "audio".`);
    }
    if (!Array.isArray(raw.scopes) || raw.scopes.length === 0
      || !raw.scopes.every(scope => typeof scope === "string" && validProcessScopes.has(scope))) {
      throw new Error(`${label}.runtime.scopes requires a non-empty list of valid scopes.`);
    }
    if (typeof raw.temporal !== "boolean") {
      throw new Error(`${label}.runtime.temporal must be a boolean.`);
    }
    const defaultDuration = raw.defaultDuration === undefined
      ? undefined
      : parseExactTime(raw.defaultDuration, `${label}.runtime.defaultDuration`);
    return {
      kind: "process",
      medium: raw.medium,
      scopes: [...(raw.scopes as readonly NleProcessScope[])],
      temporal: raw.temporal,
      ...(raw.edgeTimed === true ? { edgeTimed: true } : {}),
      ...(defaultDuration === undefined ? {} : { defaultDuration }),
    };
  }
  return {
    kind: "transition",
    defaultDuration: parseExactTime(raw.defaultDuration, `${label}.runtime.defaultDuration`),
  };
}

function parseShelfCard(raw: unknown, index: number, baseUrl: string | undefined): ShelfCard {
  if (!isPlainObject(raw)) {
    throw new Error(`Shelf card[${index}] must be an object.`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Shelf card[${index}] requires a non-empty id.`);
  }
  const id = raw.id.trim();
  assertPackId(raw.packId, `Shelf card "${id}".packId`);
  const packId = raw.packId;
  if (typeof raw.category !== "string" || !validCategories.has(raw.category)) {
    throw new Error(`Shelf card "${id}" has invalid category "${String(raw.category)}".`);
  }
  const category = raw.category as ShelfCardCategory;
  const title = parseLocalizedText(raw.title, `Shelf card "${id}".title`);
  const description = raw.description === undefined ? undefined : parseLocalizedText(raw.description, `Shelf card "${id}".description`);
  const subcategories = Array.isArray(raw.subcategories)
    ? raw.subcategories.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
    : undefined;
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
    : undefined;

  const base = {
    id,
    packId,
    category,
    title,
    ...(description === undefined ? {} : { description }),
    ...(subcategories === undefined || subcategories.length === 0 ? {} : { subcategories }),
    ...(tags === undefined || tags.length === 0 ? {} : { tags }),
  };

  if (raw.kind === "asset") {
    const asset = assertCleanPackAssetRelPath(raw.asset, `Shelf asset card "${id}".asset`);
    const inferred = classifyProjectAssetFile(asset)?.kind;
    const rawKind = typeof raw.assetKind === "string" ? raw.assetKind : inferred;
    if (typeof rawKind !== "string" || !validAssetKinds.has(rawKind)) {
      throw new Error(`Shelf asset card "${id}" assetKind must be video, image, or audio (got "${String(rawKind)}").`);
    }
    const assetKind = rawKind as ShelfAssetKind;
    if (category === "asset" && assetKind === "audio") {
      throw new Error(`Shelf audio asset card "${id}" must use category "audio", not "asset".`);
    }
    if (category === "audio" && assetKind !== "audio") {
      throw new Error(`Shelf card "${id}" in category "audio" must have assetKind "audio".`);
    }
    if (category !== "asset" && category !== "audio") {
      throw new Error(`Shelf asset card "${id}" cannot belong to category "${category}".`);
    }
    const duration = typeof raw.durationSeconds === "number" && Number.isFinite(raw.durationSeconds) && raw.durationSeconds >= 0
      ? { durationSeconds: raw.durationSeconds }
      : {};
    if (assetKind === "audio") {
      const preview = parseAudioPreview(raw.preview, `Shelf audio asset card "${id}"`);
      return {
        ...base,
        kind: "asset",
        asset,
        assetKind: "audio",
        ...(preview === undefined ? {} : { preview }),
        ...duration,
      };
    }
    const preview = parseVisualPreview(raw.preview, baseUrl, `Shelf visual asset card "${id}"`);
    return {
      ...base,
      kind: "asset",
      asset,
      assetKind,
      ...(preview === undefined ? {} : { preview }),
      ...duration,
      ...(typeof raw.width === "number" && Number.isSafeInteger(raw.width) && raw.width > 0 ? { width: raw.width } : {}),
      ...(typeof raw.height === "number" && Number.isSafeInteger(raw.height) && raw.height > 0 ? { height: raw.height } : {}),
    };
  }

  if (raw.kind !== "component" && raw.kind !== "process" && raw.kind !== "transition") {
    throw new Error(`Shelf card "${id}" has invalid kind "${String(raw.kind)}".`);
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`Shelf card "${id}" requires a non-empty package.`);
  }
  const pkg = raw.package.trim();
  assertNpmPackageName(pkg, `Shelf card "${id}".package`);
  const parsedPkg = parsePackPackageName(pkg);
  if (parsedPkg === undefined || (parsedPkg.packId !== packId && parsedPkg.packId !== corePackId)) {
    throw new Error(
      `Shelf card "${id}" violates single-Pack ownership: package "${pkg}" must belong to "@${packId}/*" or "@${corePackId}/*".`,
    );
  }
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`Shelf card "${id}" requires a non-empty offering.`);
  }
  const offering = raw.offering.trim();
  const runtime = parseRuntime(raw.runtime, raw.kind, `Shelf card "${id}"`);

  if (category === "asset") {
    throw new Error(`Shelf card "${id}" in category "asset" must have kind "asset".`);
  }
  if (category === "text" || category === "component") {
    if (raw.kind !== "component") {
      throw new Error(`Shelf card "${id}" in category "${category}" must have kind "component".`);
    }
  } else if (category === "effect") {
    if (runtime.kind !== "process" || runtime.medium !== "picture") {
      throw new Error(`Shelf card "${id}" in category "effect" must be a picture process.`);
    }
  } else if (category === "audio") {
    if (runtime.kind !== "process" || runtime.medium !== "audio") {
      throw new Error(`Shelf card "${id}" in category "audio" must be an audio asset or audio process.`);
    }
  } else if (category === "transition") {
    if (raw.kind !== "transition") {
      throw new Error(`Shelf card "${id}" in category "transition" must have kind "transition".`);
    }
  }

  let overrides: ShelfCardOverrides | undefined;
  if (isPlainObject(raw.overrides)) {
    const rawAssets = raw.overrides.assets;
    let normalizedAssets: Record<string, string> | undefined;
    if (rawAssets !== undefined) {
      if (!isPlainObject(rawAssets)) {
        throw new Error(`Shelf card "${id}".overrides.assets must be an object.`);
      }
      normalizedAssets = {};
      for (const [slot, assetRel] of Object.entries(rawAssets)) {
        normalizedAssets[slot] = assertCleanPackAssetRelPath(assetRel, `Shelf card "${id}".overrides.assets.${slot}`);
      }
    }
    overrides = {
      ...(raw.overrides as Record<string, unknown>),
      ...(normalizedAssets === undefined ? {} : { assets: normalizedAssets }),
    } as ShelfCardOverrides;
  }

  const preview = parseVisualPreview(raw.preview, baseUrl, `Shelf card "${id}"`);

  return {
    ...base,
    kind: raw.kind,
    package: pkg,
    offering,
    ...(preview === undefined ? {} : { preview }),
    runtime,
    ...(overrides === undefined ? {} : { overrides }),
  };
}

/** Parse a `shelf/v1` snapshot (`hypit.shelf.v1`). */
export function parseShelfSnapshot(
  raw: unknown,
  baseUrl?: string,
  options: ParseShelfOptions = {},
): ShelfSnapshot {
  const strict = options.strict === true;
  if (!isPlainObject(raw)) {
    throw new Error("Shelf snapshot must be a JSON object.");
  }
  if (raw.format !== shelfFormat) {
    throw new Error(`Shelf snapshot requires format "${shelfFormat}".`);
  }
  const subcategories: Partial<Record<ShelfCardCategory, readonly ShelfSubcategoryEntry[]>> = {};
  if (raw.subcategories !== undefined) {
    if (!isPlainObject(raw.subcategories)) {
      throw new Error("Shelf snapshot subcategories must be an object.");
    }
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (!validCategories.has(category)) {
        if (strict) throw new Error(`Shelf snapshot subcategories references unknown category "${category}".`);
        continue;
      }
      if (!Array.isArray(list)) {
        if (strict) throw new Error(`Shelf snapshot subcategories.${category} must be an array.`);
        continue;
      }
      const parsedSubs: ShelfSubcategoryEntry[] = [];
      for (const entry of list) {
        if (!isPlainObject(entry) || typeof entry.id !== "string" || entry.id.trim().length === 0) {
          if (strict) throw new Error(`Shelf snapshot subcategories.${category} contains invalid entry.`);
          continue;
        }
        parsedSubs.push({
          id: entry.id.trim(),
          label: parseLocalizedText(entry.label, `Shelf subcategories.${category}.${entry.id}`),
        });
      }
      if (parsedSubs.length > 0) {
        subcategories[category as ShelfCardCategory] = parsedSubs;
      }
    }
  }

  if (!Array.isArray(raw.cards)) {
    throw new Error("Shelf snapshot requires a cards array.");
  }
  const cards: ShelfCard[] = [];
  const seenCardIds = new Set<string>();
  for (let i = 0; i < raw.cards.length; i += 1) {
    try {
      const card = parseShelfCard(raw.cards[i], i, baseUrl);
      if (seenCardIds.has(card.id)) {
        throw new Error(`Shelf snapshot repeats card id "${card.id}".`);
      }
      seenCardIds.add(card.id);
      cards.push(card);
    } catch (error) {
      if (strict) throw error;
    }
  }

  return {
    format: shelfFormat,
    ...(typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0 ? { updatedAt: raw.updatedAt.trim() } : {}),
    subcategories,
    cards,
  };
}
