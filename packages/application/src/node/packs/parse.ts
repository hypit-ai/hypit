import { createHash } from "node:crypto";
import {
  assertRemotePackId,
  packEntitlements,
  packManifestFormat,
  packsIndexFormat,
  parsePackLocalizedText,
  type PackAuthor,
  type PackEntitlement,
  type PackManifest,
  type PackSlotsSummary,
} from "@hypit/project";
import type {
  PacksRemoteIndex,
  RemotePackIndexEntry,
} from "../../packs.js";

export type ParsePackOptions = {
  readonly strict?: boolean;
};

const validEntitlements = new Set<string>(packEntitlements);
const allowedManifestKeys = new Set([
  "format",
  "id",
  "title",
  "description",
  "author",
  "minEngineVersion",
]);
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

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseSemver(version: string): readonly [number, number, number, string | undefined] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version.trim());
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

function compareEngineSemver(a: string, b: string): number {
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

/** Returns true when running Hypit engine `current` satisfies `>= minimum` (or when either is absent/unparseable). */
export function isEngineVersionSatisfied(current: string | undefined, minimum: string | undefined): boolean {
  if (current === undefined || minimum === undefined) return true;
  return compareEngineSemver(current, minimum) >= 0;
}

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

/**
 * Parse a 6-field identity `pack.json` manifest (`hypit.pack.v1`, no Pack-level SemVer).
 */
export function parsePackManifest(
  raw: unknown,
  _baseUrl?: string,
  _options: ParsePackOptions = {},
): PackManifest {
  if (!isPlainObject(raw)) {
    throw new Error("Pack manifest must be a JSON object.");
  }
  for (const key of Object.keys(raw)) {
    if (!allowedManifestKeys.has(key)) {
      throw new Error(`Unknown Pack manifest field "${key}".`);
    }
  }
  if (raw.format !== packManifestFormat) {
    throw new Error(`Pack manifest requires format "${packManifestFormat}".`);
  }
  assertRemotePackId(raw.id, "Pack manifest id");
  const id = raw.id;
  const title = parsePackLocalizedText(raw.title, `Pack "${id}".title`);
  const description = raw.description === undefined
    ? undefined
    : parsePackLocalizedText(raw.description, `Pack "${id}".description`);
  const author = parseAuthor(raw.author, `Pack "${id}".author`);
  const minEngineVersion = typeof raw.minEngineVersion === "string" && raw.minEngineVersion.trim().length > 0
    ? raw.minEngineVersion.trim()
    : undefined;

  return {
    format: packManifestFormat,
    id,
    title,
    ...(description === undefined ? {} : { description }),
    ...(author === undefined ? {} : { author }),
    ...(minEngineVersion === undefined ? {} : { minEngineVersion }),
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
  _baseUrl?: string,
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
      const title = parsePackLocalizedText(entry.title, `Pack "${id}".title`);
      const description = entry.description === undefined
        ? undefined
        : parsePackLocalizedText(entry.description, `Pack "${id}".description`);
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
