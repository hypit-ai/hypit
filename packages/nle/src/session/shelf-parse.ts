import { classifyProjectAssetFile } from "@hypit/media";
import {
  assertNpmPackageName,
  assertRemotePackId,
  normalizePackAssetRelPath,
  parsePackAudioPreview,
  parsePackLocalizedText,
  parsePackPackageName,
  parsePackVisualPreview,
} from "@hypit/project";
import {
  shelfAssetKinds,
  shelfCardCategories,
  shelfFormat,
  type ShelfAssetKind,
  type ShelfCard,
  type ShelfCardCategory,
  type ShelfSnapshot,
  type ShelfSubcategoryEntry,
} from "./shelf.js";

export type ParseShelfOptions = {
  readonly strict?: boolean;
  readonly onWarning?: (message: string) => void;
};

const allowedSnapshotKeys = new Set([
  "format",
  "updatedAt",
  "subcategories",
  "cards",
]);
const validCategories = new Set<string>(shelfCardCategories);
const validAssetKinds = new Set<string>(shelfAssetKinds);
const allowedOfferingCardKeys = new Set([
  "id",
  "packId",
  "category",
  "subcategories",
  "title",
  "description",
  "kind",
  "package",
  "offering",
  "preview",
]);
const allowedAssetCardKeys = new Set([
  "id",
  "packId",
  "category",
  "subcategories",
  "title",
  "description",
  "kind",
  "asset",
  "assetKind",
  "durationSeconds",
  "preview",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
}

function cardIdHint(raw: unknown, index: number): string {
  if (isPlainObject(raw) && typeof raw.id === "string" && raw.id.trim().length > 0) {
    return raw.id.trim();
  }
  return `cards[${index}]`;
}

function parseShelfCard(raw: unknown, index: number, baseUrl: string | undefined, strict: boolean): ShelfCard {
  if (!isPlainObject(raw)) {
    throw new Error(`Shelf card[${index}] must be an object.`);
  }
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
    throw new Error(`Shelf card[${index}] requires a non-empty id.`);
  }
  const id = raw.id.trim();
  assertRemotePackId(raw.packId, `Shelf card "${id}".packId`);
  const packId = raw.packId;
  if (typeof raw.category !== "string" || !validCategories.has(raw.category)) {
    throw new Error(`Shelf card "${id}" has invalid category "${String(raw.category)}".`);
  }
  const category = raw.category as ShelfCardCategory;
  const title = parsePackLocalizedText(raw.title, `Shelf card "${id}".title`);
  const description = raw.description === undefined
    ? undefined
    : parsePackLocalizedText(raw.description, `Shelf card "${id}".description`);
  const subcategories = Array.isArray(raw.subcategories)
    ? raw.subcategories.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => s.trim())
    : undefined;

  const base = {
    id,
    packId,
    category,
    title,
    ...(description === undefined ? {} : { description }),
    ...(subcategories === undefined || subcategories.length === 0 ? {} : { subcategories }),
  };

  if (raw.kind === "asset") {
    if (strict) {
      for (const key of Object.keys(raw)) {
        if (!allowedAssetCardKeys.has(key)) {
          throw new Error(`Shelf asset card "${id}" has unexpected field "${key}".`);
        }
      }
    }
    const asset = normalizePackAssetRelPath(raw.asset, `Shelf asset card "${id}".asset`);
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
      const preview = parsePackAudioPreview(raw.preview, baseUrl, `Shelf audio asset card "${id}"`);
      return {
        ...base,
        kind: "asset",
        asset,
        assetKind: "audio",
        ...(preview === undefined ? {} : { preview }),
        ...duration,
      };
    }
    const preview = parsePackVisualPreview(raw.preview, baseUrl, `Shelf visual asset card "${id}"`);
    return {
      ...base,
      kind: "asset",
      asset,
      assetKind,
      ...(preview === undefined ? {} : { preview }),
      ...duration,
    };
  }

  if (raw.kind !== "offering") {
    throw new Error(`Shelf card "${id}" has invalid kind "${String(raw.kind)}".`);
  }
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!allowedOfferingCardKeys.has(key)) {
        throw new Error(`Shelf offering card "${id}" has unexpected field "${key}".`);
      }
    }
  }
  if (category === "asset" || category === "audio") {
    throw new Error(`Shelf offering card "${id}" cannot belong to media category "${category}".`);
  }
  if (typeof raw.package !== "string" || raw.package.trim().length === 0) {
    throw new Error(`Shelf offering card "${id}" requires a non-empty package.`);
  }
  const pkg = raw.package.trim();
  assertNpmPackageName(pkg, `Shelf offering card "${id}".package`);
  const parsedPkg = parsePackPackageName(pkg);
  if (parsedPkg === undefined || parsedPkg.packId !== packId) {
    throw new Error(
      `Shelf offering card "${id}" package "${pkg}" must belong to "@${packId}/*".`,
    );
  }
  if (typeof raw.offering !== "string" || raw.offering.trim().length === 0) {
    throw new Error(`Shelf offering card "${id}" requires a non-empty offering.`);
  }
  const offering = raw.offering.trim();
  const preview = parsePackVisualPreview(raw.preview, baseUrl, `Shelf offering card "${id}"`);

  return {
    ...base,
    kind: "offering",
    package: pkg,
    offering,
    ...(preview === undefined ? {} : { preview }),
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
  if (strict) {
    for (const key of Object.keys(raw)) {
      if (!allowedSnapshotKeys.has(key)) {
        throw new Error(`Shelf snapshot has unexpected field "${key}".`);
      }
    }
  }
  let updatedAt: string | undefined;
  if (raw.updatedAt !== undefined) {
    if (!isIsoUtcTimestamp(raw.updatedAt)) {
      throw new Error("Shelf snapshot updatedAt must be a canonical ISO-8601 UTC timestamp.");
    }
    updatedAt = raw.updatedAt;
  }
  const subcategories: Partial<Record<ShelfCardCategory, readonly ShelfSubcategoryEntry[]>> = {};
  if (raw.subcategories !== undefined) {
    if (!isPlainObject(raw.subcategories)) {
      throw new Error("Shelf snapshot subcategories must be an object.");
    }
    for (const [category, list] of Object.entries(raw.subcategories)) {
      if (!validCategories.has(category)) {
        const message = `Shelf snapshot subcategories references unknown category "${category}".`;
        if (strict) throw new Error(message);
        options.onWarning?.(`Skipped ${message}`);
        continue;
      }
      if (!Array.isArray(list)) {
        const message = `Shelf snapshot subcategories.${category} must be an array.`;
        if (strict) throw new Error(message);
        options.onWarning?.(`Skipped ${message}`);
        continue;
      }
      const parsedSubs: ShelfSubcategoryEntry[] = [];
      for (const entry of list) {
        if (!isPlainObject(entry) || typeof entry.id !== "string" || entry.id.trim().length === 0) {
          const message = `Shelf snapshot subcategories.${category} contains invalid entry.`;
          if (strict) throw new Error(message);
          options.onWarning?.(`Skipped ${message}`);
          continue;
        }
        try {
          parsedSubs.push({
            id: entry.id.trim(),
            label: parsePackLocalizedText(entry.label, `Shelf subcategories.${category}.${entry.id}`),
          });
        } catch (error) {
          if (strict) throw error;
          options.onWarning?.(
            `Skipped shelf subcategory "${category}.${entry.id.trim()}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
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
      const card = parseShelfCard(raw.cards[i], i, baseUrl, strict);
      if (seenCardIds.has(card.id)) {
        throw new Error(`Shelf snapshot repeats card id "${card.id}".`);
      }
      seenCardIds.add(card.id);
      cards.push(card);
    } catch (error) {
      if (strict) throw error;
      options.onWarning?.(
        `Skipped shelf card ${cardIdHint(raw.cards[i], i)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    format: shelfFormat,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    subcategories,
    cards,
  };
}
