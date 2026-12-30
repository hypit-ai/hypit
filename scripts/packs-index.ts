import type { PackAuthor } from "../packages/application/src/packs.ts";
import { assertRemotePackId } from "../packages/application/src/packs.ts";
import { parseLocalizedText, type LocalizedText } from "../packages/project/src/localization.ts";

/* The `packs/v1` list of official Packs that `hypit-content` publishes on the CDN. */

export const packsIndexFormat = "hypit.packs-index.v1" as const;
const packEntitlements = ["login", "claim", "pro", "restricted"] as const;
type PackEntitlement = typeof packEntitlements[number];
export type ParsePackOptions = { readonly strict?: boolean };

export type PackSlotsSummary = {
  readonly hasSkill: boolean;
  readonly hasComponents: boolean;
  readonly hasAssets: boolean;
  readonly hasTimeline: boolean;
  readonly hasCanvas: boolean;
  readonly hasScripts: boolean;
  readonly componentCount: number;
  readonly assetCount: number;
};

export type RemotePackIndexEntry = {
  readonly id: string;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
  readonly author?: PackAuthor;
  readonly entitlement: PackEntitlement;
  readonly bytes: number;
  readonly minEngineVersion?: string;
  readonly publishedAt?: string;
  readonly slots?: Partial<PackSlotsSummary>;
};

export type PacksRemoteIndex = {
  readonly format: typeof packsIndexFormat;
  readonly updatedAt?: string;
  readonly packs: readonly RemotePackIndexEntry[];
};

const validEntitlements = new Set<string>(packEntitlements);
const allowedRemoteIndexEntryKeys = new Set([
  "id",
  "title",
  "description",
  "author",
  "entitlement",
  "bytes",
  "minEngineVersion",
  "publishedAt",
  "slots",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIsoUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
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

function parseSlotsSummary(raw: unknown): Partial<PackSlotsSummary> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, boolean | number> = {};
  for (const key of ["hasSkill", "hasComponents", "hasAssets", "hasTimeline", "hasCanvas", "hasScripts"] as const) {
    if (typeof raw[key] === "boolean") out[key] = raw[key];
  }
  for (const key of ["componentCount", "assetCount"] as const) {
    if (typeof raw[key] === "number" && Number.isSafeInteger(raw[key]) && raw[key] >= 0) out[key] = raw[key];
  }
  return Object.keys(out).length > 0 ? out as Partial<PackSlotsSummary> : undefined;
}

/** Parse a remote `packs/v1` index snapshot (`hypit.packs-index.v1`). */
export function parsePacksIndex(
  raw: unknown,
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
      if (strict) {
        for (const key of Object.keys(entry)) {
          if (!allowedRemoteIndexEntryKeys.has(key)) {
            throw new Error(`Unexpected field "${key}" in packs[${i}].`);
          }
        }
      }
      assertRemotePackId(entry.id, `packs[${i}].id`);
      const id = entry.id;
      if (seenIds.has(id)) throw new Error(`Duplicate pack id "${id}" in packs index.`);
      const title = parseLocalizedText(entry.title, `Pack "${id}".title`);
      const description = entry.description === undefined
        ? undefined
        : parseLocalizedText(entry.description, `Pack "${id}".description`);
      const author = parseAuthor(entry.author, `Pack "${id}".author`);
      const entitlement: PackEntitlement = typeof entry.entitlement === "string" && validEntitlements.has(entry.entitlement)
        ? entry.entitlement as PackEntitlement
        : (strict ? (() => { throw new Error(`Pack "${id}" has invalid entitlement "${String(entry.entitlement)}".`); })() : "restricted");
      if (typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
        throw new Error(`Pack "${id}" requires positive integer bytes.`);
      }
      const minEngineVersion = typeof entry.minEngineVersion === "string" && entry.minEngineVersion.trim().length > 0
        ? entry.minEngineVersion.trim()
        : undefined;
      let publishedAt: string | undefined;
      if (entry.publishedAt !== undefined) {
        if (!isIsoUtcTimestamp(entry.publishedAt)) {
          throw new Error(`Pack "${id}".publishedAt must be a canonical ISO-8601 UTC timestamp.`);
        }
        publishedAt = entry.publishedAt;
      }
      const slots = parseSlotsSummary(entry.slots);
      seenIds.add(id);
      packs.push({
        id,
        title,
        ...(description === undefined ? {} : { description }),
        ...(author === undefined ? {} : { author }),
        entitlement,
        bytes: entry.bytes,
        ...(minEngineVersion === undefined ? {} : { minEngineVersion }),
        ...(publishedAt === undefined ? {} : { publishedAt }),
        ...(slots === undefined ? {} : { slots }),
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
